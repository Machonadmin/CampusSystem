import type { SupabaseClient } from '@supabase/supabase-js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyClient = SupabaseClient<any, any, any>

/**
 * «גשר»: ключ только ДОБАВЛЯЕТ. Посещаемость и оценки пишутся upsert'ом (одна
 * запись на студентку в уроке/задании), то есть повторная отметка заменила бы
 * существующую. Для запроса по ключу заранее находим студенток, у которых
 * запись уже есть, — маршрут отказывает, ничего не меняя.
 *
 * @returns journey_id, у которых запись уже существует (пусто — можно писать)
 */
export async function existingJourneyRows(
  sb: AnyClient,
  table: 'attendance' | 'grades',
  parentColumn: 'lesson_id' | 'assessment_id',
  parentId: string,
  journeyIds: string[],
): Promise<string[]> {
  const ids = [...new Set(journeyIds)]
  if (ids.length === 0) return []
  const { data, error } = await sb.from(table)
    .select('journey_id')
    .eq(parentColumn, parentId)
    .in('journey_id', ids)
  if (error) throw error
  return [...new Set(((data ?? []) as { journey_id: string }[]).map(r => r.journey_id))]
}
