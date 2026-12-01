import type { createServerClient } from '@/lib/supabase/server'
import { isoWeekday, parseDateUTC } from '@/lib/education/schedule-dates'
import { isMissingRelation } from '@/lib/supabase/errors'

type SB = ReturnType<typeof createServerClient>

/**
 * Перенос шаблона урока (слота) в другую группу — «בעריכה יהיה אפשר להעביר
 * שיעור לקורס» (решение владельца 2026-12-01: урок кодеша, привязанный к
 * уровню целиком, переносят в курс этого уровня, не удаляя его).
 *
 * Сам слот переносит PATCH /api/education/schedule/slots/[slotId]. Здесь —
 * уже порождённые из него уроки (генератор создаёт их на 14 дней вперёд):
 * иначе у старой группы остались бы будущие уроки, а у новой порождались бы
 * такие же — двойные уроки в календаре и посещаемости.
 *
 * Переносим только то, что ещё ничего не хранит: урок с сегодняшнего дня и
 * позже, в день недели и время начала слота, не отменён, без темы и без
 * записей в связанных таблицах (посещаемость, заметки, отсутствия…).
 * Прошедшие и «тронутые» уроки остаются в старой группе — это история.
 */

/** Таблицы со ссылкой на урок: запись хоть в одной — урок не переносим. */
export const LESSON_REFERENCE_TABLES = [
  'attendance',
  'teacher_attendance',
  'lesson_notes',
  'absence_cases',
  'lesson_roster_overrides',
  'teacher_attendance_grants',
] as const

export interface LessonCandidate {
  id: string
  scheduled_date: string
  scheduled_time: string
  is_cancelled: boolean | null
  topic: string | null
}

/** 'HH:MM' | 'HH:MM:SS' → 'HH:MM:SS' (в БД время хранится с секундами). */
export function normalizeTime(t: string): string {
  return /^\d{1,2}:\d{2}$/.test(t) ? `${t}:00` : t
}

/**
 * Какие уроки слота можно перенести вместе с ним. Чистая функция (без БД),
 * её проверяют тесты. todayStr — 'YYYY-MM-DD' (сегодня по часам кампуса).
 */
export function movableLessonIds(
  lessons: LessonCandidate[],
  slot: { day_of_week: number; start_time: string },
  todayStr: string,
  referenced: Set<string>,
): string[] {
  const start = normalizeTime(slot.start_time)
  return lessons
    .filter(l => {
      if (l.scheduled_date < todayStr) return false
      const ms = parseDateUTC(l.scheduled_date)
      if (ms === null || isoWeekday(ms) !== slot.day_of_week) return false
      if (normalizeTime(l.scheduled_time) !== start) return false
      if (l.is_cancelled) return false
      if (l.topic && l.topic.trim()) return false
      return !referenced.has(l.id)
    })
    .map(l => l.id)
}

/**
 * Переносит будущие нетронутые уроки слота из fromGroupId в toGroupId.
 * Возвращает число перенесённых. Best-effort: слот к этому моменту уже
 * перенесён, поэтому любая ошибка здесь не должна ронять правку.
 */
export async function moveSlotFutureLessons(
  sb: SB,
  slot: { class_group_id: string; day_of_week: number; start_time: string },
  toGroupId: string,
  todayStr: string,
): Promise<number> {
  const { data, error } = await sb
    .from('lessons')
    .select('id, scheduled_date, scheduled_time, is_cancelled, topic')
    .eq('class_group_id', slot.class_group_id)
    .eq('scheduled_time', normalizeTime(slot.start_time))
    .gte('scheduled_date', todayStr)
  if (error) return 0
  const lessons = (data ?? []) as LessonCandidate[]
  if (lessons.length === 0) return 0

  // Есть ли по уроку записи. Таблицы может не быть (не мигрирована) — значит,
  // и записей в ней нет. Любая другая ошибка — осторожно: ничего не переносим.
  const ids = lessons.map(l => l.id)
  const referenced = new Set<string>()
  for (const table of LESSON_REFERENCE_TABLES) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: refs, error: refErr } = await (sb as any).from(table).select('lesson_id').in('lesson_id', ids)
    if (refErr) {
      if (isMissingRelation(refErr)) continue
      return 0
    }
    for (const r of (refs ?? []) as Array<{ lesson_id: string | null }>) if (r.lesson_id) referenced.add(r.lesson_id)
  }

  let moved = 0
  for (const id of movableLessonIds(lessons, slot, todayStr, referenced)) {
    // class_group_id нет в LessonUpdate (урок обычно не переезжает) — отсюда any.
    // 23505: у новой группы уже есть урок в это время — этот оставляем как был.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: upErr } = await (sb as any).from('lessons')
      .update({ class_group_id: toGroupId })
      .eq('id', id)
      .eq('class_group_id', slot.class_group_id)
    if (!upErr) moved++
  }
  return moved
}
