import { NextRequest, NextResponse } from 'next/server'
import { getCookieLocale } from '@/lib/i18n/locale'
import { localizedRefName } from '@/lib/education/localized-ref'
import { localizedDeptName } from '@/lib/departments/localized-name'
import { requireAuth, errorResponse } from '@/lib/api/handler'
import { apiError, apiErrorWith, serverT } from '@/lib/i18n/api-errors'
import { createServerClient } from '@/lib/supabase/server'
import { todayISO } from '@/lib/dates'
import { isMissingRelation } from '@/lib/supabase/errors'
import {
  requireEducationPrivilege,
  hasEducationPrivilege,
  getEducationPrivilegeScope,
  getUserDepartmentIds,
  type EducationPrivilege,
} from '@/lib/education/permissions'
import { getActiveStagesWithTasks } from '@/lib/workflow/active-stages'
import { phoneList } from '@/lib/persons/phone'
import type {
  EducationJourneyInsert,
  JourneyStatus,
} from '@/types/database'

type EduWriteScope = 'view' | 'manage'

/** Подбирает привилегию по состоянию journey и типу доступа (view/manage). */
function pickPrivilege(status: string | null, scope: EduWriteScope): EducationPrivilege {
  if (status === 'lead')      return scope === 'manage' ? 'manage_leads' : 'view_leads'
  if (status === 'applicant') return scope === 'manage' ? 'manage_applicants' : 'view_applicants'
  return scope === 'manage' ? 'manage_students' : 'view_students'
}


function mapDbError(error: { code?: string; message?: string }): { status: number; message: string } {
  if (error.code === '23505') return { status: 409, message: serverT('record_exists') }
  if (error.code === '23503') return { status: 400, message: serverT('invalid_reference') }
  if (error.code === '23514') return { status: 400, message: serverT('db_constraint') }
  if (error.code === '22P02') return { status: 400, message: serverT('invalid_field_value_status') }
  return { status: 500, message: error.message ?? serverT('db_error') }
}

const STUDENT_STATUSES: ReadonlyArray<JourneyStatus> =
  ['student', 'graduated', 'expelled', 'on_leave']

function isStudentStatus(s: string | null): boolean {
  return !!s && (STUDENT_STATUSES as readonly string[]).includes(s)
}

/**
 * Значения enum person_education_status, существовавшие ДО миграции
 * 20260705120000 (расширение учебного цикла). Используются как безопасный
 * fallback фильтра, если миграция ещё не применена (см. GET).
 */
const BASE_ENUM_STATUSES: ReadonlyArray<JourneyStatus> =
  ['lead', 'applicant', 'student']

const JOURNEY_SELECT = `
  *,
  person:persons!applicant_profiles_person_id_fkey(id, full_name, hebrew_name, email, phones, gender, birth_date),
  primary_department:departments!education_journeys_primary_department_id_fkey(id, name, name_he, name_en),
  specialty:specialties!education_journeys_specialty_id_fkey(id, name, code),
  main_group:study_groups(id, name, name_he, year_level),
  desired_department:departments!education_journeys_desired_department_id_fkey(id, name),
  desired_specialty:specialties!education_journeys_desired_specialty_id_fkey(id, name, code)
`

/**
 * GET /api/education/journeys
 *
 * Список journeys с фильтрами:
 *   ?status=lead|applicant|student|...
 *   ?person_id=...
 *   ?department_id=...   — primary_department для студентов, desired_department иначе
 *   ?main_group_id=...
 *   ?search=...          — app-side filter по persons.full_name/hebrew/email/phones
 *   ?with_stages=1       — добавить active_stages_with_tasks (активные подэтапы
 *                          процессов + открытые задачи; колонка в списке «Приём»)
 *   ?open_only=1         — только открытые תיקים (closed_at IS NULL): закрытый
 *                          «סגירת תיק לימודים» תיק не показывается в списках
 *
 * Право: view_students (упрощение шага 2A — единое право на любой статус).
 */
export async function GET(request: NextRequest) {
  try {
    const session = await requireAuth()
    const params = request.nextUrl.searchParams

    const scope = await getEducationPrivilegeScope(session, 'view_students')
    if (!scope) {
      return apiError('no_view_permission', 403)
    }

    const sb = createServerClient()
    // Названия направлений/уровней/подразделений — на языке интерфейса.
    const lang = getCookieLocale()

    // status может быть одиночным ('applicant') или списком через запятую
    // ('student,on_leave,graduated,expelled') — для карточек учебного цикла.
    const statusRaw = params.get('status')
    const statusList = (statusRaw
      ? statusRaw.split(',').map(s => s.trim()).filter(Boolean)
      : []) as JourneyStatus[]

    // Департамент для скоупа/фильтра: primary_department, если все статусы —
    // студенческого цикла, иначе desired_department.
    const scopedByPrimary = statusList.length > 0 && statusList.every(s => isStudentStatus(s))

    const personId = params.get('person_id')
    const deptFilter = params.get('department_id')
    const mainGroupId = params.get('main_group_id')
    // Каталог по маршруту/году (owner: фильтр студенток = «מסלול + שנה»).
    const trackFilter = params.get('track_id')
    const yearLevelRaw = params.get('year_level')
    const yearLevelFilter = yearLevelRaw && Number.isFinite(Number(yearLevelRaw)) ? Number(yearLevelRaw) : null
    const openOnly = params.get('open_only') === '1'

    // Маршрут хранится в journey_study_tracks. С миграции 20260903100200 строк
    // может быть НЕСКОЛЬКО на journey (primary + additional), поэтому фильтр по
    // маршруту даёт набор journey_id с дедупликацией. Пусто → сразу пустой список.
    let trackJourneyIds: string[] | null = null
    if (trackFilter) {
      const { data: tjRows, error: tjErr } = await sb
        .from('journey_study_tracks')
        .select('journey_id')
        .eq('track_id', trackFilter)
      if (tjErr && !isMissingRelation(tjErr)) throw tjErr
      trackJourneyIds = [...new Set((tjRows ?? []).map(r => r.journey_id))]
      if (trackJourneyIds.length === 0) return NextResponse.json({ journeys: [] })
    }

    let myDepts: string[] | null = null
    if (scope === 'department') {
      myDepts = await getUserDepartmentIds(session.person_id)
      if (myDepts.length === 0) return NextResponse.json({ journeys: [] })
    }

    // scope='own' (преподаватель): только студентки его собственных групп
    // (class_teachers → class_enrollments.journey_id). Раньше 'own' не
    // фильтровался вовсе — преподаватель получал ВЕСЬ список журналов института.
    let ownJourneyIds: string[] | null = null
    if (scope === 'own') {
      const { data: ct } = await sb.from('class_teachers').select('class_group_id').eq('teacher_id', session.person_id)
      const groupIds = [...new Set((ct ?? []).map((r: { class_group_id: string }) => r.class_group_id))]
      if (groupIds.length === 0) return NextResponse.json({ journeys: [] })
      const { data: enr } = await sb.from('class_enrollments').select('journey_id').in('class_group_id', groupIds)
      ownJourneyIds = [...new Set((enr ?? []).map((r: { journey_id: string }) => r.journey_id))]
      if (ownJourneyIds.length === 0) return NextResponse.json({ journeys: [] })
    }

    // Многоструктурное членство (טורו ⊂ אוניברסיטה): journey_ids, чьё членство
    // (journey_structures) попадает в scope руководителя — он видит их наравне с
    // primary-студентками. Деплой-безопасно: нет таблицы → пустой набор (как раньше).
    let membershipIds: string[] = []
    if (myDepts && myDepts.length > 0 && scopedByPrimary) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const msRes = await (sb as any).from('journey_structures').select('journey_id').in('department_id', myDepts)
      if (!msRes.error && msRes.data) {
        membershipIds = Array.from(new Set((msRes.data as Array<{ journey_id: string }>).map(r => r.journey_id)))
      }
    }

    // Собирает запрос заново под конкретный набор статусов (нужно для fallback,
    // т.к. PostgrestBuilder одноразовый).
    function buildQuery(statuses: JourneyStatus[]) {
      let qb = sb.from('education_journeys').select(JOURNEY_SELECT)
      if (statuses.length === 1) qb = qb.eq('education_status', statuses[0])
      else if (statuses.length > 1) qb = qb.in('education_status', statuses)
      if (personId) qb = qb.eq('person_id', personId)
      if (deptFilter) {
        qb = scopedByPrimary
          ? qb.eq('primary_department_id', deptFilter)
          : qb.eq('desired_department_id', deptFilter)
      }
      if (mainGroupId) qb = qb.eq('main_group_id', mainGroupId)
      if (openOnly) qb = qb.is('closed_at', null)
      if (yearLevelFilter != null) qb = qb.eq('year_level', yearLevelFilter)
      if (trackJourneyIds) qb = qb.in('id', trackJourneyIds)
      if (ownJourneyIds) qb = qb.in('id', ownJourneyIds)
      if (myDepts) {
        if (scopedByPrimary) {
          // primary в scope ИЛИ есть членство в scope (общий доступ к студентке).
          qb = membershipIds.length > 0
            ? qb.or(`primary_department_id.in.(${myDepts.join(',')}),id.in.(${membershipIds.join(',')})`)
            : qb.in('primary_department_id', myDepts)
        } else {
          qb = qb.in('desired_department_id', myDepts)
        }
      }
      return qb.order('opened_at', { ascending: false })
    }

    let { data, error } = await buildQuery(statusList)

    // Устойчивость к не-расширенному enum: если БД ещё не знает значения
    // учебного цикла (on_leave/graduated/expelled — до применения миграции
    // 20260705120000), PostgREST вернёт 22P02 на литерал в фильтре. В этом
    // случае повторяем запрос только с базовыми (гарантированно существующими)
    // статусами, чтобы список студентов не падал целиком.
    if (error && error.code === '22P02' && statusList.length > 0) {
      const safe = statusList.filter(s => BASE_ENUM_STATUSES.includes(s))
      if (safe.length !== statusList.length) {
        ;({ data, error } = await buildQuery(safe))
      }
    }
    if (error) throw error

    const search = params.get('search')?.trim().toLowerCase()
    let filtered = data ?? []
    if (search) {
      filtered = filtered.filter(j => {
        const p = j.person as {
          full_name?: string | null
          hebrew_name?: string | null
          email?: string | null
          phones?: unknown
        } | null
        if (!p) return false
        return (
          (p.full_name ?? '').toLowerCase().includes(search) ||
          (p.hebrew_name ?? '').toLowerCase().includes(search) ||
          (p.email ?? '').toLowerCase().includes(search) ||
          JSON.stringify(p.phones ?? {}).toLowerCase().includes(search)
        )
      })
    }

    // Прикрепляем направления (lead_interests с именами справочника) к каждому journey
    const personIds = Array.from(
      new Set(
        filtered
          .map(j => (j.person as { id?: string } | null)?.id ?? (j as { person_id?: string }).person_id)
          .filter((id): id is string => !!id)
      )
    )
    if (personIds.length > 0) {
      const { data: interests } = await sb
        .from('lead_interests')
        .select('person_id, free_text, direction:reference_directions(name_ru, name_he, name_en, department:departments(name, name_he, name_en)), level:reference_levels(name_ru, name_he, name_en)')
        .in('person_id', personIds)

      type InterestOut = { free_text: string | null; direction_name: string | null; level_name: string | null; department_name: string | null }
      const interestMap = new Map<string, InterestOut[]>()
      for (const i of interests ?? []) {
        const dir = (i.direction as unknown) as { name_ru: string; name_he: string | null; name_en: string | null; department: { name: string; name_he: string | null; name_en: string | null } | null } | null
        const lvl = (i.level as unknown) as { name_ru: string; name_he: string | null; name_en: string | null } | null
        if (!interestMap.has(i.person_id)) interestMap.set(i.person_id, [])
        interestMap.get(i.person_id)!.push({
          free_text: i.free_text,
          direction_name: dir ? localizedRefName(dir, lang) : null,
          level_name: lvl ? localizedRefName(lvl, lang) : null,
          department_name: dir?.department ? localizedDeptName(dir.department, lang) : null,
        })
      }
      filtered = filtered.map(j => {
        const pid = (j.person as { id?: string } | null)?.id ?? (j as { person_id?: string }).person_id
        return { ...j, interests: (pid && interestMap.get(pid)) || [] }
      })
    }

    // Активные подэтапы с задачами — только по запросу (?with_stages=1),
    // чтобы не нагружать другие списки (студенты и т.п.)
    if (params.get('with_stages') === '1' && filtered.length > 0) {
      const stagesMap = await getActiveStagesWithTasks(sb, filtered.map(j => j.id))
      filtered = filtered.map(j => ({
        ...j,
        active_stages_with_tasks: stagesMap.get(j.id) ?? [],
      }))
    }

    return NextResponse.json({ journeys: filtered })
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
 * POST /api/education/journeys
 *
 * Body:
 *   { person_id?, new_person?, education_status, desired_department_id?, primary_department_id?, ... }
 *
 * Право: manage_students (упрощение шага 2A).
 * Department для проверки:
 *   - student-статусы → primary_department_id (обязателен)
 *   - иначе          → desired_department_id (если указан)
 */
export async function POST(request: NextRequest) {
  try {
    const session = await requireAuth()
    const body = await request.json() as {
      person_id?: string
      new_person?: {
        last_name?: string | null
        first_name?: string
        middle_name?: string | null
        full_name?: string   // legacy fallback → first_name
        hebrew_name?: string
        gender?: string
        birth_date?: string
        email?: string
        phones?: unknown
      }
      education_status?: JourneyStatus
      desired_department_id?: string | null
      desired_specialty_id?: string | null
      primary_department_id?: string | null
      specialty_id?: string | null
      main_group_id?: string | null
      year_level?: number | null
      year_start?: number | null
      enrolled_at?: string | null
      opened_at?: string | null
      application_date?: string | null
      referral_source?: string | null
      notes?: string | null
    }

    if (!body.person_id && !body.new_person) {
      return apiError('person_id_or_new_person_required', 400)
    }
    if (body.person_id && body.new_person) {
      return apiError('person_id_xor_new_person', 400)
    }
    if (!body.education_status) {
      return apiError('education_status_required', 400)
    }

    const status = body.education_status

    let deptForCheck: string | null = null
    if (isStudentStatus(status)) {
      deptForCheck = body.primary_department_id ?? null
      if (!deptForCheck) {
        return apiError('primary_department_id_required_student', 400)
      }
    } else {
      deptForCheck = body.desired_department_id ?? null
    }

    const priv = pickPrivilege(status, 'manage')
    if (deptForCheck) {
      await requireEducationPrivilege(priv, { department_id: deptForCheck })
    } else {
      const allowed = await hasEducationPrivilege(session, priv, {})
      if (!allowed) {
        return apiError('no_permission_create_journey', 403)
      }
    }

    const sb = createServerClient()

    if (body.specialty_id) {
      const { data: spec } = await sb
        .from('specialties')
        .select('department_id')
        .eq('id', body.specialty_id)
        .maybeSingle()
      if (!spec) return apiError('specialty_not_found', 400)
      if (body.primary_department_id && spec.department_id !== body.primary_department_id) {
        return apiError('specialty_other_department', 400)
      }
    }

    let personId: string
    let createdPersonId: string | null = null

    if (body.person_id) {
      const { data: existing } = await sb
        .from('persons')
        .select('id')
        .eq('id', body.person_id)
        .maybeSingle()
      if (!existing) return apiError('person_record_not_found', 400)
      personId = body.person_id
    } else {
      const np = body.new_person!
      const npFirstName = np.first_name?.trim() || np.full_name?.trim() || ''
      if (!npFirstName) return apiError('new_person_name_required', 400)
      const npLastName   = np.first_name?.trim() ? (np.last_name?.trim() || null) : null
      const npMiddleName = np.first_name?.trim() ? (np.middle_name?.trim() || null) : null

      const { data: newP, error: createErr } = await sb
        .from('persons')
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .insert({
          last_name: npLastName,
          first_name: npFirstName,
          middle_name: npMiddleName,
          hebrew_name: np.hebrew_name?.trim() || null,
          gender: np.gender || null,
          birth_date: np.birth_date || null,
          email: np.email?.trim() || null,
          // Канонизируем в [{type, number}] как во всём приложении — раньше
          // сюда могли попасть голые строки, и телефон «пропадал» у читателей.
          phones: phoneList(np.phones).map(number => ({ type: 'mobile', number })),
          address: {},
          notes: null,
        } as any)
        .select('id')
        .single()
      if (createErr || !newP) {
        const m = mapDbError(createErr ?? { message: serverT('person_create_failed') })
        return apiErrorWith('person_create_failed_reason', m.status, { message: m.message })
      }
      personId = newP.id
      createdPersonId = newP.id
    }

    const insert: EducationJourneyInsert = {
      person_id: personId,
      education_status: status,
      opened_at: body.opened_at ?? todayISO(),
      closed_at: null,
      application_date: body.application_date ?? null,
      interview_date: null,
      decision_date: null,
      referral_source: body.referral_source ?? null,
      rejection_reason: null,
      community_contact_name: null,
      community_contact_role: null,
      community_phone: null,
      community_email: null,
      institution: null,
      direction: null,
      level: null,
      desired_department_id: body.desired_department_id ?? null,
      desired_specialty_id: body.desired_specialty_id ?? null,
      primary_department_id: body.primary_department_id ?? null,
      specialty_id: body.specialty_id ?? null,
      main_group_id: body.main_group_id ?? null,
      year_level: body.year_level ?? null,
      year_start: body.year_start ?? null,
      enrolled_at: body.enrolled_at ?? null,
      status: 'new',
      notes: body.notes?.trim() || null,
    }

    const { data: journey, error: jErr } = await sb
      .from('education_journeys')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .insert(insert as any)
      .select(JOURNEY_SELECT)
      .single()

    if (jErr) {
      if (createdPersonId) await sb.from('persons').delete().eq('id', createdPersonId)
      const m = mapDbError(jErr)
      return errorResponse(m)
    }


    return NextResponse.json(journey, { status: 201 })
  } catch (err: unknown) {
    const e = err as { status?: number; message?: string; code?: string }
    if (e.code) {
      const m = mapDbError(e)
      return errorResponse(m)
    }
    return errorResponse(e)
  }
}
