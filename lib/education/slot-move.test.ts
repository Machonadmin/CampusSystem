import { describe, expect, it } from 'vitest'
import { movableLessonIds, normalizeTime, type LessonCandidate } from './slot-move'

// 2026-12-07 и 2026-12-14 — понедельники (ISO 1), 2026-12-08 — вторник.
const slot = { day_of_week: 1, start_time: '11:00:00' }
const today = '2026-12-01'
const lesson = (id: string, date: string, extra: Partial<LessonCandidate> = {}): LessonCandidate => ({
  id, scheduled_date: date, scheduled_time: '11:00:00', is_cancelled: false, topic: null, ...extra,
})

describe('movableLessonIds', () => {
  it('moves future untouched lessons of the slot', () => {
    const ls = [lesson('a', '2026-12-07'), lesson('b', '2026-12-14')]
    expect(movableLessonIds(ls, slot, today, new Set())).toEqual(['a', 'b'])
  })

  it('keeps past lessons in the old group', () => {
    expect(movableLessonIds([lesson('p', '2026-11-30')], slot, today, new Set())).toEqual([])
  })

  it('moves a lesson dated today if nothing was recorded', () => {
    const mondayToday = '2026-12-07'
    expect(movableLessonIds([lesson('t', '2026-12-07')], slot, mondayToday, new Set())).toEqual(['t'])
  })

  it('keeps lessons with attendance, notes or other records', () => {
    expect(movableLessonIds([lesson('a', '2026-12-07')], slot, today, new Set(['a']))).toEqual([])
  })

  it('keeps cancelled lessons and lessons with a topic', () => {
    const ls = [lesson('c', '2026-12-07', { is_cancelled: true }), lesson('t', '2026-12-14', { topic: 'פרק א' })]
    expect(movableLessonIds(ls, slot, today, new Set())).toEqual([])
  })

  it('moves a lesson whose topic is only blank', () => {
    expect(movableLessonIds([lesson('b', '2026-12-07', { topic: '  ' })], slot, today, new Set())).toEqual(['b'])
  })

  it('ignores lessons of another weekday or start time', () => {
    const ls = [lesson('tue', '2026-12-08'), lesson('late', '2026-12-07', { scheduled_time: '12:00:00' })]
    expect(movableLessonIds(ls, slot, today, new Set())).toEqual([])
  })

  it('matches HH:MM slot time against HH:MM:SS lesson time', () => {
    expect(movableLessonIds([lesson('a', '2026-12-07')], { day_of_week: 1, start_time: '11:00' }, today, new Set())).toEqual(['a'])
  })

  it('treats Sunday as day 7', () => {
    expect(movableLessonIds([lesson('s', '2026-12-06')], { day_of_week: 7, start_time: '11:00:00' }, today, new Set())).toEqual(['s'])
  })
})

describe('normalizeTime', () => {
  it('adds seconds only when missing', () => {
    expect(normalizeTime('09:15')).toBe('09:15:00')
    expect(normalizeTime('09:15:00')).toBe('09:15:00')
  })
})
