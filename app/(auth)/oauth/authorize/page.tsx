import { redirect } from 'next/navigation'
import { getSession } from '@/lib/auth/session'
import { isApiKeySession } from '@/lib/auth/jwt'
import { getCookieLocale } from '@/lib/i18n/locale'
import { InstitutionLogo } from '@/components/ui/InstitutionLogo'
import { checkAuthorizeRequest } from '@/lib/oauth/authorize'
import { canConnectClaude } from '@/lib/oauth/grant'
import { assistantForRedirect } from '@/lib/oauth/core'
import ruMessages from '@/messages/ru.json'
import heMessages from '@/messages/he.json'
import enMessages from '@/messages/en.json'
import ConsentButtons from './ConsentButtons'

const messagesByLocale = { ru: ruMessages, he: heMessages, en: enMessages }

/**
 * /oauth/authorize — «חיבור ל-Claude». Claude открывает эту страницу, когда
 * сотрудник добавляет מחבר. Не вошёл → обычный вход и назад сюда. Вошёл →
 * объяснение, что Claude сможет делать, и «אישור» / «ביטול».
 */
export default async function AuthorizePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const t = messagesByLocale[getCookieLocale()].oauth
  const raw = await searchParams
  const query = new URLSearchParams()
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') query.set(k, v)

  const check = await checkAuthorizeRequest(query)
  if (!check.ok) return <Shell><p style={{ color: 'var(--danger)', fontSize: 14, margin: 0 }}>{t.bad_request}</p></Shell>

  const session = await getSession()
  if (!session || isApiKeySession(session)) {
    redirect(`/login?from=${encodeURIComponent(`/oauth/authorize?${query.toString()}`)}`)
  }
  if (session.principal === 'student') return <Shell><p style={{ fontSize: 14, margin: 0 }}>{t.no_permission}</p></Shell>
  if (session.imp_by) return <Shell><p style={{ fontSize: 14, margin: 0 }}>{t.impersonation}</p></Shell>
  if (!(await canConnectClaude(session.person_id))) {
    return <Shell><p style={{ fontSize: 14, margin: 0, lineHeight: 1.6 }}>{t.no_permission}</p></Shell>
  }

  // Имя помощника — по адресу возврата (его не подделать), а не по client_name.
  const app = assistantForRedirect(check.req.redirectUri) ?? 'AI'
  const fill = (text: string) => text.replaceAll('{app}', app)

  return (
    <Shell>
      <h1 style={{ fontSize: 18, fontWeight: 700, margin: 0, color: 'var(--text)' }}>{fill(t.title)}</h1>
      <p style={{ fontSize: 14, margin: 0, color: 'var(--text)', lineHeight: 1.6 }}>
        {fill(t.intro).replace('{name}', session.full_name ?? session.login_email)}
      </p>
      <ul style={{ margin: 0, paddingInlineStart: 20, fontSize: 13.5, color: 'var(--text)', lineHeight: 1.7 }}>
        <li>{fill(t.can_see)}</li>
        <li>{fill(t.can_add)}</li>
        <li>{fill(t.cannot)}</li>
        <li>{fill(t.logged)}</li>
      </ul>
      <ConsentButtons params={query.toString()} />
    </Shell>
  )
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24,
      background: 'radial-gradient(1100px 520px at 50% -8%, var(--accent-tint), transparent 62%), var(--bg)',
    }}>
      <div style={{ width: '100%', maxWidth: 440, display: 'grid', gap: 18 }}>
        <div style={{ display: 'flex', justifyContent: 'center' }}><InstitutionLogo height={56} priority /></div>
        <div style={{
          background: 'var(--surface)', borderRadius: 18, boxShadow: 'var(--shadow)', border: '1px solid var(--border)',
          padding: 28, display: 'grid', gap: 14,
        }}>
          {children}
        </div>
      </div>
    </div>
  )
}
