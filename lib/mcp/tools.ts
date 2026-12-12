import { NextRequest } from 'next/server'
import { GET as myLessonsGET } from '@/app/api/education/my-lessons/route'
import { GET as myGroupsGET } from '@/app/api/education/my-groups/route'
import { GET as studentsGET } from '@/app/api/education/students/route'
import { GET as journeyGET } from '@/app/api/education/journeys/[id]/route'
import { GET as evaluationsGET, POST as evaluationsPOST } from '@/app/api/education/journeys/[id]/evaluations/route'
import { GET as attendanceGET, POST as attendancePOST } from '@/app/api/education/lessons/[lessonId]/attendance/route'
import { GET as notesGET, POST as notesPOST } from '@/app/api/education/lessons/[lessonId]/notes/route'
import { GET as groupAssessmentsGET } from '@/app/api/education/class-groups/[id]/assessments/route'
import { GET as gradesGET, POST as gradesPOST } from '@/app/api/education/assessments/[id]/grades/route'
import { API_CATALOG } from './api-catalog.generated'
import { GatewayInputError, callRoute, responseText, systemMap } from './gateway'
import type { HttpMethod } from './gateway-types'
import { GET as myTracksGET } from '@/app/api/education/my-track/route'
import {
  GET as trackStudentsGET, POST as trackStudentsPOST, PATCH as trackStudentsPATCH, DELETE as trackStudentsDELETE,
} from '@/app/api/education/my-track/[trackId]/students/route'

/**
 * «חיבור ל-Claude»: действия, которые Claude может выполнить от имени
 * сотрудника. Каждое действие — вызов СУЩЕСТВУЮЩЕГО маршрута системы в том же
 * процессе: сессию сотрудника маршрут берёт из cookie, которую подложил
 * middleware по ключу. Поэтому права (какие уроки, группы, студентки ему
 * видны и куда он может писать) проверяет сам маршрут — ровно как на экране.
 * Пишущие действия — только добавление (посещаемость и оценки по ключу не
 * перезаписывают существующие: lib/api-keys/no-overwrite.ts).
 *
 * Базовый адрес 'http://internal.invalid' — заглушка для конструктора URL:
 * никакого исходящего запроса нет (как в /api/education/students).
 */

const INTERNAL_BASE = 'http://internal.invalid'

/** Ответ инструмента не должен быть огромным (у Claude предел ~150 тыс. символов). */
export const MAX_RESULT_CHARS = 100_000

type Args = Record<string, unknown>
type JsonSchema = Record<string, unknown>

export interface McpTool {
  name: string
  title: string
  description: string
  inputSchema: JsonSchema
  /** true — действие меняет данные (нужен ключ с правом добавления). */
  write: boolean
  /**
   * true — действие снимает/удаляет (сейчас только «снять студентку с моего
   * маршрута» — то же, что кнопка на экране «המסלול שלי»; решение владельца
   * 08.12.2026: по Claude ответственный маршрута может то же, что на экране).
   */
  destructive?: boolean
  /** Что записать в журнал ключа рядом с именем действия (напр. метод и путь шлюза). */
  logDetail?: (args: Args) => string
  run(args: Args): Promise<Response>
}

export class ToolInputError extends Error {}

function str(args: Args, key: string, opts: { required?: boolean; max?: number } = {}): string | undefined {
  const v = args[key]
  if (v === undefined || v === null || v === '') {
    if (opts.required) throw new ToolInputError(`"${key}" is required`)
    return undefined
  }
  if (typeof v !== 'string') throw new ToolInputError(`"${key}" must be a string`)
  const s = v.trim()
  if (opts.required && !s) throw new ToolInputError(`"${key}" is required`)
  if (s.length > (opts.max ?? 200)) throw new ToolInputError(`"${key}" is too long`)
  return s
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function id(args: Args, key: string): string {
  const v = str(args, key, { required: true })!
  if (!UUID_RE.test(v)) throw new ToolInputError(`"${key}" must be an id (UUID) returned by another tool`)
  return v
}

function entries(args: Args): Record<string, unknown>[] {
  const v = args.entries
  if (!Array.isArray(v) || v.length === 0) throw new ToolInputError('"entries" must be a non-empty array')
  if (v.length > 200) throw new ToolInputError('"entries" is too long (max 200)')
  return v.map((e, i) => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw new ToolInputError(`entries[${i}] must be an object`)
    return e as Record<string, unknown>
  })
}

function get(path: string, query: Record<string, string | undefined> = {}): NextRequest {
  const url = new URL(path, INTERNAL_BASE)
  for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, v)
  return new NextRequest(url)
}

function post(path: string, body: unknown, method: 'POST' | 'PATCH' = 'POST'): NextRequest {
  return new NextRequest(new URL(path, INTERNAL_BASE), {
    method,
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })
}

function del(path: string, query: Record<string, string>): NextRequest {
  const url = new URL(path, INTERNAL_BASE)
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
  return new NextRequest(url, { method: 'DELETE' })
}

/** Маршруты «המסלול שלי» типизированы как Response | undefined (ветка guard). */
const must = (r: Response | undefined): Response => r ?? Response.json({ error: 'No response' }, { status: 500 })

const p = <T>(params: T) => ({ params: Promise.resolve(params) })

const idProp = (what: string) => ({ type: 'string', description: `${what} (UUID returned by another tool)` })

/** Компактная строка студентки для поиска: без лишних полей. */
interface StudentRow {
  id?: string
  education_status?: string | null
  person?: { full_name?: string | null; hebrew_name?: string | null } | null
  main_group?: { name?: string | null } | null
  primary_department?: { name?: string | null } | null
}

export function compactStudents(rows: StudentRow[], name: string | undefined, limit = 50) {
  const needle = (name ?? '').trim().toLowerCase()
  const filtered = needle
    ? rows.filter(r => [r.person?.full_name, r.person?.hebrew_name].some(n => (n ?? '').toLowerCase().includes(needle)))
    : rows
  return {
    total: filtered.length,
    shown: Math.min(filtered.length, limit),
    students: filtered.slice(0, limit).map(r => ({
      journey_id: r.id ?? null,
      full_name: r.person?.full_name ?? null,
      hebrew_name: r.person?.hebrew_name ?? null,
      status: r.education_status ?? null,
      group: r.main_group?.name ?? null,
      department: r.primary_department?.name ?? null,
    })),
  }
}

/** «המסלול שלי» — ответ GET /api/education/my-track/[trackId]/students. */
interface TrackLiteRow { id: string; name_he?: string | null; name_en?: string | null }
interface TrackStudentRow {
  journey_id: string
  name?: string | null
  department?: { name?: string | null } | null
  tracks?: Array<{ track_id: string; role: string; specialization_id?: string | null }>
}
export interface TrackStudentsPayload {
  track?: TrackLiteRow | null
  catalog?: TrackLiteRow[]
  specializations?: Array<{ id: string; track_id: string; name_he?: string | null; name_en?: string | null; is_active?: boolean }>
  students?: TrackStudentRow[]
}
export type TrackFilter = 'all' | 'free' | 'mine'

/**
 * Компактный список для Claude: те же студентки, что на экране «המסלול שלי»
 * (все студентки института), с фильтром как там: все / без маршрута / в этом
 * маршруте, и поиском по имени.
 */
export function compactTrackStudents(data: TrackStudentsPayload, filter: TrackFilter, name: string | undefined, limit = 200) {
  const trackId = data.track?.id ?? ''
  const nameOf = new Map((data.catalog ?? []).map(t => [t.id, t.name_he || t.name_en || t.id]))
  const specName = new Map((data.specializations ?? []).map(sp => [sp.id, sp.name_he || sp.name_en || sp.id]))
  const needle = (name ?? '').trim().toLowerCase()
  const filtered = (data.students ?? []).filter(st => {
    const tracks = st.tracks ?? []
    if (filter === 'free' && tracks.length > 0) return false
    if (filter === 'mine' && !tracks.some(r => r.track_id === trackId)) return false
    return !needle || (st.name ?? '').toLowerCase().includes(needle)
  })
  return {
    track: data.track ? { id: data.track.id, name: data.track.name_he || data.track.name_en || data.track.id } : null,
    filter,
    total: filtered.length,
    shown: Math.min(filtered.length, limit),
    specializations: (data.specializations ?? [])
      .filter(sp => sp.track_id === trackId && sp.is_active !== false)
      .map(sp => ({ id: sp.id, name: sp.name_he || sp.name_en || sp.id })),
    students: filtered.slice(0, limit).map(st => ({
      journey_id: st.journey_id,
      name: st.name ?? null,
      department: st.department?.name ?? null,
      tracks: (st.tracks ?? []).map(r => ({
        track: nameOf.get(r.track_id) ?? r.track_id,
        role: r.role,
        specialization: r.specialization_id ? (specName.get(r.specialization_id) ?? null) : null,
      })),
    })),
  }
}

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'my_lessons',
    title: 'השיעורים שלי',
    description: 'Lessons the employee teaches on a given day, with attendance counts. Returns lesson ids for other tools.',
    inputSchema: {
      type: 'object',
      properties: { date: { type: 'string', description: 'Day in YYYY-MM-DD format. Default: today.' } },
      additionalProperties: false,
    },
    write: false,
    run: async args => {
      const date = str(args, 'date', { max: 10 })
      if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ToolInputError('"date" must be YYYY-MM-DD')
      return myLessonsGET(get('/api/education/my-lessons', { date }))
    },
  },
  {
    name: 'my_groups',
    title: 'הקבוצות שלי',
    description: 'Class groups the employee is responsible for. Returns class group ids.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    write: false,
    run: async () => myGroupsGET(),
  },
  {
    name: 'find_students',
    title: 'חיפוש תלמידות',
    description: 'Students the employee can see, optionally filtered by part of the name. Returns journey ids (journey_id) used by other tools. At most 50 results.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Part of the student\'s name (any language). Empty: all.' } },
      additionalProperties: false,
    },
    write: false,
    run: async args => {
      const name = str(args, 'name', { max: 100 })
      const res = await studentsGET(get('/api/education/students'))
      if (!res.ok) return res
      const data = await res.json() as { students?: StudentRow[] }
      return Response.json(compactStudents(data.students ?? [], name))
    },
  },
  {
    name: 'student_details',
    title: 'כרטיס תלמידה',
    description: 'Full card of one student (personal details, department, group, status).',
    inputSchema: { type: 'object', properties: { journey_id: idProp('Student journey id') }, required: ['journey_id'], additionalProperties: false },
    write: false,
    run: async args => {
      const j = id(args, 'journey_id')
      return journeyGET(get(`/api/education/journeys/${j}`), p({ id: j }))
    },
  },
  {
    name: 'student_evaluations',
    title: 'חוות דעת על תלמידה',
    description: 'Written evaluations about a student.',
    inputSchema: { type: 'object', properties: { journey_id: idProp('Student journey id') }, required: ['journey_id'], additionalProperties: false },
    write: false,
    run: async args => {
      const j = id(args, 'journey_id')
      return evaluationsGET(get(`/api/education/journeys/${j}/evaluations`), p({ id: j }))
    },
  },
  {
    name: 'lesson_attendance',
    title: 'נוכחות בשיעור',
    description: 'Roster of a lesson with each student\'s attendance status (present / late / absent / not marked yet).',
    inputSchema: { type: 'object', properties: { lesson_id: idProp('Lesson id') }, required: ['lesson_id'], additionalProperties: false },
    write: false,
    run: async args => {
      const l = id(args, 'lesson_id')
      return attendanceGET(get(`/api/education/lessons/${l}/attendance`), p({ lessonId: l }))
    },
  },
  {
    name: 'lesson_notes',
    title: 'הערות לשיעור',
    description: 'Notes written about a lesson.',
    inputSchema: { type: 'object', properties: { lesson_id: idProp('Lesson id') }, required: ['lesson_id'], additionalProperties: false },
    write: false,
    run: async args => {
      const l = id(args, 'lesson_id')
      return notesGET(get(`/api/education/lessons/${l}/notes`), p({ lessonId: l }))
    },
  },
  {
    name: 'group_assessments',
    title: 'מטלות ומבחנים של קבוצה',
    description: 'Assessments (tests, assignments) of a class group, with their max score. Returns assessment ids.',
    inputSchema: { type: 'object', properties: { class_group_id: idProp('Class group id') }, required: ['class_group_id'], additionalProperties: false },
    write: false,
    run: async args => {
      const g = id(args, 'class_group_id')
      return groupAssessmentsGET(get(`/api/education/class-groups/${g}/assessments`), p({ id: g }))
    },
  },
  {
    name: 'assessment_grades',
    title: 'ציונים במטלה',
    description: 'Grades of all students in one assessment (empty score: not graded yet).',
    inputSchema: { type: 'object', properties: { assessment_id: idProp('Assessment id') }, required: ['assessment_id'], additionalProperties: false },
    write: false,
    run: async args => {
      const a = id(args, 'assessment_id')
      return gradesGET(get(`/api/education/assessments/${a}/grades`), p({ id: a }))
    },
  },
  {
    name: 'mark_attendance',
    title: 'סימון נוכחות',
    description: 'Mark attendance in a lesson for students who are NOT marked yet. An existing mark cannot be changed through Claude: the system refuses, and the employee changes it on the screen.',
    inputSchema: {
      type: 'object',
      properties: {
        lesson_id: idProp('Lesson id'),
        entries: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          items: {
            type: 'object',
            properties: {
              journey_id: idProp('Student journey id'),
              status: { type: 'string', enum: ['present', 'late', 'absent'] },
            },
            required: ['journey_id', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['lesson_id', 'entries'],
      additionalProperties: false,
    },
    write: true,
    run: async args => {
      const l = id(args, 'lesson_id')
      const list = entries(args).map(e => ({ journey_id: e.journey_id, status: e.status }))
      return attendancePOST(post(`/api/education/lessons/${l}/attendance`, { entries: list }), p({ lessonId: l }))
    },
  },
  {
    name: 'enter_grades',
    title: 'הזנת ציונים',
    description: 'Enter grades in an assessment for students who have NO grade yet (score between 0 and the assessment max score). An existing grade cannot be changed through Claude.',
    inputSchema: {
      type: 'object',
      properties: {
        assessment_id: idProp('Assessment id'),
        entries: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          items: {
            type: 'object',
            properties: {
              journey_id: idProp('Student journey id'),
              score: { type: 'number', minimum: 0 },
              comment: { type: 'string' },
            },
            required: ['journey_id', 'score'],
            additionalProperties: false,
          },
        },
      },
      required: ['assessment_id', 'entries'],
      additionalProperties: false,
    },
    write: true,
    run: async args => {
      const a = id(args, 'assessment_id')
      const list = entries(args).map(e => ({ journey_id: e.journey_id, score: e.score, comment: e.comment }))
      return gradesPOST(post(`/api/education/assessments/${a}/grades`, { entries: list }), p({ id: a }))
    },
  },
  {
    name: 'add_lesson_note',
    title: 'הוספת הערה לשיעור',
    description: 'Add a new note to a lesson (up to 4000 characters).',
    inputSchema: {
      type: 'object',
      properties: { lesson_id: idProp('Lesson id'), text: { type: 'string', maxLength: 4000 } },
      required: ['lesson_id', 'text'],
      additionalProperties: false,
    },
    write: true,
    run: async args => {
      const l = id(args, 'lesson_id')
      const text = str(args, 'text', { required: true, max: 4000 })
      return notesPOST(post(`/api/education/lessons/${l}/notes`, { body: text }), p({ lessonId: l }))
    },
  },
  {
    name: 'add_student_evaluation',
    title: 'הוספת חוות דעת על תלמידה',
    description: 'Add a new written evaluation about a student (up to 6000 characters).',
    inputSchema: {
      type: 'object',
      properties: { journey_id: idProp('Student journey id'), text: { type: 'string', maxLength: 6000 } },
      required: ['journey_id', 'text'],
      additionalProperties: false,
    },
    write: true,
    run: async args => {
      const j = id(args, 'journey_id')
      const text = str(args, 'text', { required: true, max: 6000 })
      return evaluationsPOST(post(`/api/education/journeys/${j}/evaluations`, { body: text }), p({ id: j }))
    },
  },
  {
    name: 'my_tracks',
    title: 'המסלולים שלי',
    description: 'Afternoon study tracks (מסלולים) the employee is responsible for, as on the "המסלול שלי" screen. Returns track ids for the other track tools. Judaic studies (לימודי קודש) are not tracks.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    write: false,
    run: async () => myTracksGET(),
  },
  {
    name: 'track_students',
    title: 'תלמידות ומסלולים',
    description: 'All students of the institute with their current afternoon tracks, for one track the employee manages (as on the "המסלול שלי" screen). filter: "all" (default), "free" (no track yet: can be added), "mine" (already in this track). Also returns the track specializations (מגמות).',
    inputSchema: {
      type: 'object',
      properties: {
        track_id: idProp('Track id from my_tracks'),
        filter: { type: 'string', enum: ['all', 'free', 'mine'], description: 'Default: all.' },
        name: { type: 'string', description: 'Part of the student\'s name. Empty: all.' },
      },
      required: ['track_id'],
      additionalProperties: false,
    },
    write: false,
    run: async args => {
      const t = id(args, 'track_id')
      const f = str(args, 'filter', { max: 10 }) ?? 'all'
      if (f !== 'all' && f !== 'free' && f !== 'mine') throw new ToolInputError('"filter" must be all, free or mine')
      const name = str(args, 'name', { max: 100 })
      const res = must(await trackStudentsGET(get(`/api/education/my-track/${t}/students`), p({ trackId: t })))
      if (!res.ok) return res
      return Response.json(compactTrackStudents(await res.json() as TrackStudentsPayload, f, name))
    },
  },
  {
    name: 'add_student_to_track',
    title: 'שיוך תלמידה למסלול',
    description: 'Add a student to a track the employee manages. Same rules as on the screen: a student who is already in another track cannot be taken (the only allowed pair is Touro together with a university track); a student has at most two tracks.',
    inputSchema: {
      type: 'object',
      properties: { track_id: idProp('Track id from my_tracks'), journey_id: idProp('Student journey id') },
      required: ['track_id', 'journey_id'],
      additionalProperties: false,
    },
    write: true,
    run: async args => {
      const t = id(args, 'track_id')
      const j = id(args, 'journey_id')
      return must(await trackStudentsPOST(post(`/api/education/my-track/${t}/students`, { journey_id: j }), p({ trackId: t })))
    },
  },
  {
    name: 'remove_student_from_track',
    title: 'הסרת תלמידה מהמסלול',
    description: 'Remove a student from a track the employee manages (as the remove button on the screen). If it was her main track and she also has an additional one, the additional becomes main.',
    inputSchema: {
      type: 'object',
      properties: { track_id: idProp('Track id from my_tracks'), journey_id: idProp('Student journey id') },
      required: ['track_id', 'journey_id'],
      additionalProperties: false,
    },
    write: true,
    destructive: true,
    run: async args => {
      const t = id(args, 'track_id')
      const j = id(args, 'journey_id')
      return must(await trackStudentsDELETE(del(`/api/education/my-track/${t}/students`, { journey_id: j }), p({ trackId: t })))
    },
  },
  {
    name: 'set_student_specialization',
    title: 'בחירת מגמה לתלמידה',
    description: 'Choose the specialization (מגמה) of a student inside a track the employee manages, or clear it (specialization_id empty). Specialization ids come from track_students.',
    inputSchema: {
      type: 'object',
      properties: {
        track_id: idProp('Track id from my_tracks'),
        journey_id: idProp('Student journey id'),
        specialization_id: { type: 'string', description: 'Specialization id from track_students. Empty or missing: clear.' },
      },
      required: ['track_id', 'journey_id'],
      additionalProperties: false,
    },
    write: true,
    run: async args => {
      const t = id(args, 'track_id')
      const j = id(args, 'journey_id')
      const spec = str(args, 'specialization_id', { max: 40 }) ? id(args, 'specialization_id') : null
      return must(await trackStudentsPATCH(
        post(`/api/education/my-track/${t}/students`, { journey_id: j, specialization_id: spec }, 'PATCH'),
        p({ trackId: t }),
      ))
    },
  },
]

function queryArg(args: Args): Record<string, string> | undefined {
  const v = args.query
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'object' || Array.isArray(v)) throw new ToolInputError('"query" must be an object of strings')
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (val === undefined || val === null) continue
    if (!['string', 'number', 'boolean'].includes(typeof val)) throw new ToolInputError(`query.${k} must be a string`)
    out[k] = String(val)
  }
  return out
}

async function gateway(method: HttpMethod, args: Args): Promise<Response> {
  const path = str(args, 'path', { required: true, max: 300 })!
  try {
    const res = await callRoute(API_CATALOG, { method, path, query: queryArg(args), body: method === 'GET' ? undefined : args.body })
    // Текст (или описание файла) отдаём с тем же статусом: ошибка маршрута остаётся ошибкой.
    return new Response(await responseText(res), { status: res.status, headers: { 'content-type': 'application/json' } })
  } catch (e) {
    if (e instanceof GatewayInputError) throw new ToolInputError(e.message)
    throw e
  }
}

const gatewayLog = (method: unknown, path: unknown) => `${String(method ?? '')} ${String(path ?? '')}`.slice(0, 400)

/**
 * «שער» (решение владельца 08.12.2026): всё, что сотрудник может на экранах,
 * он может и через Claude. Права проверяет сам маршрут (lib/mcp/gateway.ts).
 */
export const GATEWAY_TOOLS: readonly McpTool[] = [
  {
    name: 'system_map',
    title: 'מפת המערכת',
    description: 'Map of everything in the system that can be read or done (its internal API routes), for system_read and system_action. Without arguments: all areas and their routes. With "area" (e.g. "education", "persons", "finance") or "search": routes with descriptions. Use it when no dedicated tool fits.',
    inputSchema: {
      type: 'object',
      properties: {
        area: { type: 'string', description: 'Area name, the part after /api/ (e.g. "education").' },
        search: { type: 'string', description: 'Word to look for in paths and descriptions.' },
      },
      additionalProperties: false,
    },
    write: false,
    run: async args => Response.json(systemMap(API_CATALOG, str(args, 'area', { max: 100 }), str(args, 'search', { max: 100 }))),
  },
  {
    name: 'system_read',
    title: 'קריאה מהמערכת',
    description: 'Read anything the employee can see on the system screens: GET on a route from system_map. Fill [bracket] parts of the path with real ids. The system checks the employee\'s permissions exactly as on the screen.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Route path from system_map with ids filled in, e.g. /api/education/journeys/<id>.' },
        query: { type: 'object', description: 'Query parameters (strings), e.g. {"q": "Sara"}.', additionalProperties: { type: 'string' } },
      },
      required: ['path'],
      additionalProperties: false,
    },
    write: false,
    logDetail: args => gatewayLog('GET', args.path),
    run: async args => gateway('GET', args),
  },
  {
    name: 'system_action',
    title: 'פעולה במערכת',
    description: 'Do anything the employee can do on the system screens: create (POST), update (PUT/PATCH) or delete (DELETE) through a route from system_map. The system checks the employee\'s permissions exactly as on the screen. ALWAYS show the employee exactly what will change and get explicit confirmation first; deleting cannot be undone.',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE'] },
        path: { type: 'string', description: 'Route path from system_map with ids filled in.' },
        query: { type: 'object', description: 'Query parameters (strings).', additionalProperties: { type: 'string' } },
        body: { type: 'object', description: 'JSON body, as the screen sends it. Read the route first if unsure of the fields.' },
      },
      required: ['method', 'path'],
      additionalProperties: false,
    },
    write: true,
    destructive: true,
    logDetail: args => gatewayLog(args.method, args.path),
    run: async args => {
      const m = str(args, 'method', { required: true, max: 10 })!.toUpperCase()
      if (m !== 'POST' && m !== 'PUT' && m !== 'PATCH' && m !== 'DELETE') throw new ToolInputError('"method" must be POST, PUT, PATCH or DELETE')
      if (args.body !== undefined && (typeof args.body !== 'object' || args.body === null)) throw new ToolInputError('"body" must be a JSON object or array')
      return gateway(m, args)
    },
  },
]

/** Все действия чата: отдельные инструменты + «שער». */
export const ALL_MCP_TOOLS: readonly McpTool[] = [...MCP_TOOLS, ...GATEWAY_TOOLS]

/** Адрес «только чтение» (/api/mcp/read): ни одного пишущего действия. */
export const READ_ONLY_MCP_TOOLS: readonly McpTool[] = ALL_MCP_TOOLS.filter(t => !t.write)

/** Описание инструментов для tools/list (без внутренних полей). */
export function toolList(tools: readonly McpTool[] = ALL_MCP_TOOLS) {
  return tools.map(t => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: {
      title: t.title,
      readOnlyHint: !t.write,
      destructiveHint: !!t.destructive,
      idempotentHint: !t.write,
      openWorldHint: false,
    },
  }))
}
