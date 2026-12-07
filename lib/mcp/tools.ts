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
  /** true — действие добавляет данные (нужен ключ с правом добавления). */
  write: boolean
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

function post(path: string, body: unknown): NextRequest {
  return new NextRequest(new URL(path, INTERNAL_BASE), {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })
}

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
]

/** Описание инструментов для tools/list (без внутренних полей). */
export function toolList(tools: readonly McpTool[] = MCP_TOOLS) {
  return tools.map(t => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: {
      title: t.title,
      readOnlyHint: !t.write,
      destructiveHint: false,
      idempotentHint: !t.write,
      openWorldHint: false,
    },
  }))
}
