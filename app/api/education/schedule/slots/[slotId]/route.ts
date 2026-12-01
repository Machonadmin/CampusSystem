import { NextRequest, NextResponse } from 'next/server'
import { apiError, serverT } from '@/lib/i18n/api-errors'
import { createServerClient } from '@/lib/supabase/server'
import { requireEducationPrivilege } from '@/lib/education/permissions'
import { getClassGroupTarget, getSlotAccess } from '@/lib/education/lesson-access'
import { detectSlotConflicts } from '@/lib/education/slot-conflict-check'
import { collidesWithKodesh } from '@/lib/education/kodesh-schedule'
import { KODESH_DEPT_ID } from '@/lib/education/kodesh-exceptions'
import { createNotifications } from '@/lib/notifications/create'
import type { ScheduleSlotUpdate } from '@/types/database'
import { isMissingColumn } from '@/lib/supabase/errors'
import { parseOptionalUuid } from '@/lib/education/slot-fields'
import { errorResponse } from '@/lib/api/handler'
import { moveSlotFutureLessons } from '@/lib/education/slot-move'
import { todayISO } from '@/lib/dates'

/**
 * Уведомляет преподавателей и учениц группы о переносе кабинета урока.
 * Возвращает число уведомлённых. Best-effort (createNotifications не бросает).
 * Тексты уведомлений — на иврите (как в остальных уведомлениях проекта).
 */
async function notifyRoomMove(
  sb: ReturnType<typeof createServerClient>,
  classGroupId: string,
  room: string,
): Promise<number> {
  const { data: g } = await sb.from('class_groups').select('name').eq('id', classGroupId).maybeSingle()
  const groupName = (g as { name?: string } | null)?.name ?? ''

  const recipients = new Set<string>()
  const { data: ct } = await sb.from('class_teachers').select('teacher_id').eq('class_group_id', classGroupId)
  for (const r of (ct ?? []) as Array<{ teacher_id: string }>) recipients.add(r.teacher_id)
  const { data: enr } = await sb.from('class_enrollments').select('journey_id').eq('class_group_id', classGroupId)
  const journeyIds = [...new Set((enr ?? []).map(r => (r as { journey_id: string }).journey_id).filter(Boolean))]
  if (journeyIds.length) {
    const { data: jr } = await sb.from('education_journeys').select('person_id').in('id', journeyIds)
    for (const j of (jr ?? []) as Array<{ person_id: string | null }>) if (j.person_id) recipients.add(j.person_id)
  }
  if (recipients.size === 0) return 0

  await createNotifications(sb, [...recipients].map(pid => ({
    person_id: pid,
    type: 'lesson_room_moved',
    title: 'השיעור עבר חדר',
    body: `קבוצה ${groupName}: החדר החדש הוא ${room}`,
    link: '/dashboard/calendar',
    metadata: { class_group_id: classGroupId, room },
  })))
  return recipients.size
}

function mapDbError(error: { code?: string; message?: string }): { status: number; message: string } {
  if (error.code === '22P02') return { status: 400, message: serverT('invalid_id') }
  if (error.code === '23503') return { status: 400, message: serverT('invalid_reference') }
  if (error.code === '23505') return { status: 409, message: serverT('slot_exists_day_time') }
  if (error.code === '23514') return { status: 400, message: serverT('db_constraint_slot') }
  return { status: 500, message: error.message ?? serverT('db_error') }
}

/** 'HH:MM' | 'HH:MM:SS' → секунды от полуночи, или null если формат неверен. */
function timeToSeconds(t: string): number | null {
  const m = t.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (!m) return null
  const h = Number(m[1]), mi = Number(m[2]), s = m[3] ? Number(m[3]) : 0
  if (h > 23 || mi > 59 || s > 59) return null
  return h * 3600 + mi * 60 + s
}

/**
 * PATCH /api/education/schedule/slots/[slotId]
 * Правка слота. Право: set_lesson_topics в контексте группы слота.
 * Разрешено менять: day_of_week, start_time, end_time, room, room_id/building_id,
 * subject_id, teacher_id и class_group_id (перенос в другую группу — тогда право
 * нужно и на новую группу).
 * Уже сгенерированные уроки не трогает — кроме переноса в другую группу без
 * смены дня/времени: тогда будущие нетронутые уроки слота переезжают вместе с
 * ним (lib/education/slot-move.ts), чтобы не было двойных уроков.
 */
export async function PATCH(request: NextRequest, props: { params: Promise<{ slotId: string }> }) {
  const params = await props.params
  try {
    const body = await request.json() as {
      day_of_week?: number
      start_time?: string
      end_time?: string
      room?: string | null
      room_id?: string | null
      building_id?: string | null
      subject_id?: string | null
      teacher_id?: string | null
      class_group_id?: string | null
    }

    const sb = createServerClient()

    const access = await getSlotAccess(sb, params.slotId)
    if (!access) return apiError('slot_not_found', 404)

    const session = await requireEducationPrivilege('set_lesson_topics', access.target)

    // class_group_id нет в ScheduleSlotUpdate (обычно слот не переезжает) —
    // здесь он разрешён явно, только через проверку права на новую группу ниже.
    const update: ScheduleSlotUpdate & { class_group_id?: string } = {}

    // Перенос в другую группу: урок кодеша, привязанный к уровню целиком,
    // переносят в курс этого уровня (решение владельца 2026-12-01). Право
    // set_lesson_topics нужно и на старую группу (проверено выше), и на новую.
    const newGroup = parseOptionalUuid(body.class_group_id)
    if (!newGroup.ok) return apiError('invalid_id', 400)
    const moveTo = newGroup.provided && newGroup.value && newGroup.value !== access.slot.class_group_id
      ? newGroup.value
      : null
    let effTarget = access.target
    if (moveTo) {
      const newTarget = await getClassGroupTarget(sb, moveTo)
      if (!newTarget) return apiError('group_not_found', 404)
      await requireEducationPrivilege('set_lesson_topics', newTarget)
      effTarget = newTarget
      update.class_group_id = moveTo
    }
    const effGroupId = moveTo ?? access.slot.class_group_id

    if (body.day_of_week !== undefined) {
      const dow = Number(body.day_of_week)
      if (!Number.isInteger(dow) || dow < 1 || dow > 7) {
        return apiError('day_of_week_1_7', 400)
      }
      update.day_of_week = dow
    }
    if (body.start_time !== undefined) {
      const s = body.start_time?.trim()
      if (!s || timeToSeconds(s) === null) {
        return apiError('invalid_start_time_format', 400)
      }
      update.start_time = s
    }
    if (body.end_time !== undefined) {
      const e = body.end_time?.trim()
      if (!e || timeToSeconds(e) === null) {
        return apiError('invalid_end_time_format', 400)
      }
      update.end_time = e
    }
    if (body.room !== undefined) update.room = body.room?.trim() || null

    // Собственные предмет/преподаватель слота (NULL = наследовать от группы).
    // Формат проверяем ДО БД — иначе кривой id вернулся бы как 22P02.
    const subjectId = parseOptionalUuid(body.subject_id)
    if (!subjectId.ok) return apiError('invalid_id', 400)
    const teacherId = parseOptionalUuid(body.teacher_id)
    if (!teacherId.ok) return apiError('invalid_id', 400)

    const locationChanged = body.room_id !== undefined || body.building_id !== undefined
    const extraChanged = locationChanged || subjectId.provided || teacherId.provided
    if (Object.keys(update).length === 0 && !extraChanged) {
      return apiError('no_changes', 400)
    }

    // Итоговые значения слота (то, что меняется — берём из body, остальное — старое).
    const effStart = timeToSeconds(update.start_time ?? access.slot.start_time)
    const effEnd = timeToSeconds(update.end_time ?? access.slot.end_time)
    if (effStart !== null && effEnd !== null && effEnd <= effStart) {
      return apiError('end_after_start', 400)
    }
    const effDow = (update.day_of_week ?? access.slot.day_of_week) as number
    const oldRoom = (access.slot as { room: string | null }).room
    const effRoom = body.room !== undefined ? (update.room ?? null) : oldRoom

    // Детект конфликтов ДО правки. КОМНАТА — жёсткая блокировка (409):
    // заставляем выбрать свободный кабинет. Учитель/ученицы — мягкие.
    let softConflicts: Awaited<ReturnType<typeof detectSlotConflicts>> = []
    if (effStart !== null && effEnd !== null) {
      let conflicts: Awaited<ReturnType<typeof detectSlotConflicts>> = []
      try {
        conflicts = await detectSlotConflicts(sb, {
          classGroupId: effGroupId, dayOfWeek: effDow,
          startSec: effStart, endSec: effEnd, room: effRoom, roomId: body.room_id ?? null,
          // Преподаватель ПОСЛЕ правки: присланный, иначе уже сохранённый.
          teacherId: teacherId.provided
            ? teacherId.value
            : ((access.slot as { teacher_id?: string | null }).teacher_id ?? null),
        }, params.slotId)
      } catch { /* детект не должен ронять правку */ }
      const roomConflict = conflicts.find(c => c.kind === 'room')
      if (roomConflict) {
        return NextResponse.json({
          error: serverT('room_taken').replace('{room}', roomConflict.detail ?? '').replace('{group}', roomConflict.group_name),
          room_conflict: roomConflict,
        }, { status: 409 })
      }
      softConflicts = conflicts.filter(c => c.kind !== 'room')
    }

    // Основная правка (day/time/room-текст). Если менялись только room_id/
    // building_id — пропускаем update(update) и просто читаем строку.
    let data: unknown
    if (Object.keys(update).length > 0) {
      const res = await sb.from('class_schedule_slots').update(update).eq('id', params.slotId).select('*').maybeSingle()
      if (res.error) { const m = mapDbError(res.error); return errorResponse(m) }
      if (!res.data) return apiError('slot_not_found', 404)
      data = res.data
    } else {
      const res = await sb.from('class_schedule_slots').select('*').eq('id', params.slotId).maybeSingle()
      if (res.error) { const m = mapDbError(res.error); return errorResponse(m) }
      if (!res.data) return apiError('slot_not_found', 404)
      data = res.data
    }

    // Колонки поздних миграций (building_id/room_id, subject_id/teacher_id) —
    // отдельным деплой-безопасным UPDATE: их может ещё не быть в базе.
    // ВАЖНО: пишем только то, что реально пришло в теле. Раньше форма слала все
    // поля сразу, и любая правка молча обнуляла building_id/room_id.
    if (extraChanged) {
      const extra: Record<string, unknown> = {}
      if (locationChanged) {
        extra.room_id = body.room_id ?? null
        extra.building_id = body.building_id ?? null
      }
      if (subjectId.provided) extra.subject_id = subjectId.value
      if (teacherId.provided) extra.teacher_id = teacherId.value
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error: locErr } = await (sb as any).from('class_schedule_slots')
        .update(extra).eq('id', params.slotId)
      if (locErr && !isMissingColumn(locErr)) throw locErr
    }

    // Пересчёт утверждения при изменении дня/времени — чтобы правку нельзя было
    // использовать в обход (создать вне кодеш-времени, потом сдвинуть в него).
    // Не-מנהל כללי, попавший в зарезервированное окно → 'pending'; иначе (или
    // вне кодеш-времени) → 'active'. Деплой-безопасно (колонки может не быть).
    let pending = false
    if (moveTo || update.day_of_week !== undefined || update.start_time !== undefined || update.end_time !== undefined) {
      const effStartStr = update.start_time ?? access.slot.start_time
      const effEndStr = update.end_time ?? access.slot.end_time
      const inKodesh = (effTarget as { department_id?: string }).department_id !== KODESH_DEPT_ID
        && collidesWithKodesh(effDow, effStartStr, effEndStr)
      const newStatus = inKodesh && !session.roles.includes('superadmin') ? 'pending' : 'active'
      const patch: Record<string, unknown> = { approval_status: newStatus }
      if (newStatus === 'pending') patch.requested_by = session.person_id
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error: apErr } = await (sb as any).from('class_schedule_slots').update(patch).eq('id', params.slotId)
      if (!apErr && newStatus === 'pending') pending = true
    }

    // Перенос в другую группу без смены дня/времени: будущие нетронутые уроки
    // слота переезжают с ним. Если слот ушёл на утверждение — не переносим:
    // уроки появятся только после אישור, как у любого нового слота. При смене
    // дня/времени старые уроки остаются как были (то же, что и без переноса).
    if (moveTo && !pending
      && effDow === access.slot.day_of_week
      && effStart === timeToSeconds(access.slot.start_time)) {
      try {
        await moveSlotFutureLessons(sb, access.slot, moveTo, todayISO())
      } catch { /* best-effort: слот уже перенесён */ }
    }

    // Перенос кабинета (текст комнаты изменился на непустой) → уведомляем всех
    // משובצים (преподаватели + ученицы) — решение владельца «התראה».
    let notified = 0
    if (effRoom && effRoom !== oldRoom) {
      try { notified = await notifyRoomMove(sb, effGroupId, effRoom) } catch { /* best-effort */ }
    }

    return NextResponse.json({
      ...(data as object),
      ...(pending ? { pending: true } : {}),
      ...(softConflicts.length ? { conflicts: softConflicts } : {}),
      ...(notified ? { room_move_notified: notified } : {}),
    })
  } catch (err: unknown) {
    const e = err as { status?: number; message?: string; code?: string }
    if (e.code) {
      const m = mapDbError(e)
      return errorResponse(m)
    }
    return errorResponse(e)
  }
}

/**
 * DELETE /api/education/schedule/slots/[slotId]
 * Удаление слота. Право: set_lesson_topics в контексте группы слота.
 * НЕ трогает никакие уроки (lessons) — слот лишь шаблон.
 */
export async function DELETE(_request: NextRequest, props: { params: Promise<{ slotId: string }> }) {
  const params = await props.params
  try {
    const sb = createServerClient()

    const access = await getSlotAccess(sb, params.slotId)
    if (!access) return apiError('slot_not_found', 404)

    await requireEducationPrivilege('set_lesson_topics', access.target)

    const { error } = await sb.from('class_schedule_slots').delete().eq('id', params.slotId)
    if (error) throw error

    return NextResponse.json({ ok: true })
  } catch (err: unknown) {
    const e = err as { status?: number; message?: string; code?: string }
    if (e.code) {
      const m = mapDbError(e)
      return errorResponse(m)
    }
    return errorResponse(e)
  }
}
