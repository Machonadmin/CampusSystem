import { describe, it, expect } from 'vitest'
import { ALL_MCP_TOOLS, MCP_TOOLS, READ_ONLY_MCP_TOOLS, compactStudents, compactTrackStudents, toolList } from './tools'

describe('MCP tools', () => {
  it('every tool has a title and annotations; destructive ones are marked', () => {
    for (const t of toolList()) expect(t.title).toBeTruthy()
    expect(toolList().filter(t => t.annotations.destructiveHint).map(t => t.name).sort())
      .toEqual(['remove_student_from_track', 'system_action'])
  })

  it('gateway: system_read is read-only, system_action writes and validates its method', async () => {
    const read = toolList().find(t => t.name === 'system_read')!
    expect(read.annotations.readOnlyHint).toBe(true)
    const act = ALL_MCP_TOOLS.find(t => t.name === 'system_action')!
    expect(act.write).toBe(true)
    await expect(act.run({ method: 'GET', path: '/api/persons' })).rejects.toThrow('method')
    await expect(act.run({ method: 'DELETE', path: '/api/../auth' })).rejects.toThrow('Invalid path')
    expect(act.logDetail!({ method: 'DELETE', path: '/api/x/1' })).toBe('DELETE /api/x/1')
  })

  it('gateway refuses denied areas without loading any route', async () => {
    const act = ALL_MCP_TOOLS.find(t => t.name === 'system_action')!
    const res = await act.run({ method: 'POST', path: '/api/settings/api-keys' })
    expect(res.status).toBe(403)
    const read = ALL_MCP_TOOLS.find(t => t.name === 'system_read')!
    expect((await read.run({ path: '/api/auth/impersonate' })).status).toBe(403)
    expect((await read.run({ path: '/api/no/such/route' })).status).toBe(404)
  })

  it('writing tools are exactly the expected ones', () => {
    expect(MCP_TOOLS.filter(t => t.write).map(t => t.name).sort()).toEqual([
      'add_lesson_note', 'add_student_evaluation', 'add_student_to_track', 'enter_grades', 'mark_attendance',
      'remove_student_from_track', 'set_student_specialization',
    ])
  })

  it('track tools refuse bad ids and a bad filter before any route is called', async () => {
    const ok = '11111111-1111-4111-8111-111111111111'
    const ts = MCP_TOOLS.find(x => x.name === 'track_students')!
    await expect(ts.run({ track_id: '../x' })).rejects.toThrow('UUID')
    await expect(ts.run({ track_id: ok, filter: 'everyone' })).rejects.toThrow('filter')
    const add = MCP_TOOLS.find(x => x.name === 'add_student_to_track')!
    await expect(add.run({ track_id: ok, journey_id: 'nope' })).rejects.toThrow('UUID')
    const spec = MCP_TOOLS.find(x => x.name === 'set_student_specialization')!
    await expect(spec.run({ track_id: ok, journey_id: ok, specialization_id: 'x' })).rejects.toThrow('UUID')
  })

  it('compactTrackStudents filters all / free / mine and names tracks', () => {
    const data = {
      track: { id: 'T', name_he: 'טורו' },
      catalog: [{ id: 'T', name_he: 'טורו' }, { id: 'U', name_he: 'אוניברסיטה' }],
      specializations: [{ id: 'S', track_id: 'U', name_he: 'כלכלה', is_active: true }],
      students: [
        { journey_id: 'a', name: 'שרה לוי', tracks: [] },
        { journey_id: 'b', name: 'רבקה כהן', tracks: [{ track_id: 'T', role: 'primary' }] },
        { journey_id: 'c', name: 'לאה לוי', tracks: [{ track_id: 'U', role: 'primary', specialization_id: 'S' }] },
      ],
    }
    expect(compactTrackStudents(data, 'all', undefined).total).toBe(3)
    expect(compactTrackStudents(data, 'free', undefined).students.map(s => s.journey_id)).toEqual(['a'])
    expect(compactTrackStudents(data, 'mine', undefined).students.map(s => s.journey_id)).toEqual(['b'])
    expect(compactTrackStudents(data, 'all', 'לוי').students.map(s => s.journey_id)).toEqual(['a', 'c'])
    expect(compactTrackStudents(data, 'all', 'לאה').students[0].tracks)
      .toEqual([{ track: 'אוניברסיטה', role: 'primary', specialization: 'כלכלה' }])
  })

  it('bad ids are refused before any route is called', async () => {
    const t = MCP_TOOLS.find(x => x.name === 'lesson_attendance')!
    await expect(t.run({ lesson_id: '../../settings' })).rejects.toThrow('UUID')
    const m = MCP_TOOLS.find(x => x.name === 'mark_attendance')!
    await expect(m.run({ lesson_id: '11111111-1111-4111-8111-111111111111', entries: [] })).rejects.toThrow('non-empty')
  })

  it('compactStudents filters by name and keeps only short fields', () => {
    const rows = [
      { id: 'a', education_status: 'student', person: { full_name: 'Sara Levi', hebrew_name: 'שרה לוי' }, main_group: { name: 'G1' } },
      { id: 'b', education_status: 'student', person: { full_name: 'Rivka Cohen', hebrew_name: 'רבקה כהן' } },
    ]
    expect(compactStudents(rows, 'לוי').students.map(s => s.journey_id)).toEqual(['a'])
    expect(compactStudents(rows, 'cohen').students[0]).toEqual({
      journey_id: 'b', full_name: 'Rivka Cohen', hebrew_name: 'רבקה כהן', status: 'student', group: null, department: null,
    })
    expect(compactStudents(rows, undefined, 1)).toMatchObject({ total: 2, shown: 1 })
  })

  it('read-only address has no writing tool, but keeps all reading ones', () => {
    expect(READ_ONLY_MCP_TOOLS.some(t => t.write)).toBe(false)
    expect(READ_ONLY_MCP_TOOLS.length).toBe(ALL_MCP_TOOLS.filter(t => !t.write).length)
    expect(READ_ONLY_MCP_TOOLS.map(t => t.name)).not.toContain('system_action')
    expect(READ_ONLY_MCP_TOOLS.map(t => t.name)).toContain('system_read')
  })
})
