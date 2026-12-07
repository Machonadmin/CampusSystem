import { describe, it, expect } from 'vitest'
import { MCP_TOOLS, compactStudents, toolList } from './tools'

describe('MCP tools', () => {
  it('every tool has a title and annotations; nothing is destructive', () => {
    for (const t of toolList()) {
      expect(t.title).toBeTruthy()
      expect(t.annotations.destructiveHint).toBe(false)
    }
  })

  it('writing tools are exactly the add-only ones', () => {
    expect(MCP_TOOLS.filter(t => t.write).map(t => t.name).sort())
      .toEqual(['add_lesson_note', 'add_student_evaluation', 'enter_grades', 'mark_attendance'])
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
})
