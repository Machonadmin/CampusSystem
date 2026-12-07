import { redirect } from 'next/navigation'
import { getSession } from '@/lib/auth/session'
import ApiKeysClient from './ApiKeysClient'

/**
 * «גשר» — личные ключи доступа к API. Выдаёт и отзывает только superadmin.
 */
export default async function ApiKeysPage() {
  const session = await getSession()
  if (!session) redirect('/login')
  if (!session.roles.includes('superadmin')) redirect('/dashboard')

  return <ApiKeysClient />
}
