'use client'

import { useCallback, useEffect, useState } from 'react'
import { ModuleHeader } from '@/components/ui/ModuleHeader'
import { SkeletonRows } from '@/components/ui/Skeleton'
import EmptyState from '@/components/ui/EmptyState'
import { Button } from '@/components/ui/Button'
import { confirmDialog } from '@/components/ui/ConfirmDialog'
import { useTranslations, useLang } from '@/lib/i18n/LanguageContext'

interface KeyRow {
  id: string
  person_id: string
  person_name: string
  label: string
  key_prefix: string
  can_write: boolean
  expires_at: string | null
  revoked_at: string | null
  last_used_at: string | null
  created_at: string
  /** 'claude' — подключение «חיבור ל-Claude»: ключ живёт час и обновляется, срок — у refresh-токена. */
  kind?: 'key' | 'claude'
  refresh_expires_at?: string | null
}

/** До какого времени ключ/подключение действует (у Claude — срок refresh-токена). */
function validUntil(k: KeyRow): string | null {
  return k.kind === 'claude' ? (k.refresh_expires_at ?? null) : k.expires_at
}

function isActive(k: KeyRow): boolean {
  const until = validUntil(k)
  return !k.revoked_at && !(until && Date.parse(until) <= Date.now())
}

interface UserRow {
  person_id: string
  full_name: string
  hebrew_name: string | null
  is_active: boolean
}

/**
 * Экран «מפתחות גישה» (גשר): список ключей, выдача нового (ключ показывается
 * один раз), отзыв. Ключ работает с правами выбранного сотрудника; удалять
 * ключом нельзя никогда, «только чтение» — только GET (lib/api-keys/policy.ts).
 */
export default function ApiKeysClient() {
  const t = useTranslations('settings.api_keys')
  const tNav = useTranslations('navigation')
  const { lang } = useLang()

  const [keys, setKeys] = useState<KeyRow[]>([])
  const [users, setUsers] = useState<UserRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [personId, setPersonId] = useState('')
  const [label, setLabel] = useState('')
  const [canWrite, setCanWrite] = useState(false)
  const [expiresAt, setExpiresAt] = useState('')
  const [saving, setSaving] = useState(false)
  const [newKey, setNewKey] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const load = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      const [kRes, uRes] = await Promise.all([fetch('/api/settings/api-keys'), fetch('/api/settings/users')])
      if (!kRes.ok) { setError(t('load_error')); return }
      setKeys(((await kRes.json()) as { keys?: KeyRow[] }).keys ?? [])
      if (uRes.ok) setUsers(((await uRes.json()) as UserRow[]).filter(u => u.is_active))
    } catch {
      setError(t('load_error'))
    } finally { setLoading(false) }
  }, [t])

  useEffect(() => { load() }, [load])

  const fmt = (iso: string | null) => {
    if (!iso) return '—'
    try {
      return new Intl.DateTimeFormat(lang === 'he' ? 'he-IL' : lang === 'en' ? 'en-GB' : 'ru-RU', {
        dateStyle: 'short', timeStyle: 'short',
      }).format(new Date(iso))
    } catch { return iso }
  }

  async function create() {
    setError(null)
    if (!personId) { setError(t('err_person')); return }
    if (!label.trim()) { setError(t('err_label')); return }
    setSaving(true)
    try {
      const res = await fetch('/api/settings/api-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          person_id: personId,
          label: label.trim(),
          can_write: canWrite,
          expires_at: expiresAt ? new Date(`${expiresAt}T23:59:59`).toISOString() : null,
        }),
      })
      const b = await res.json().catch(() => ({})) as { key?: string; error?: string }
      if (!res.ok || !b.key) { setError(b.error ?? t('create_error')); return }
      setNewKey(b.key); setCopied(false)
      setPersonId(''); setLabel(''); setCanWrite(false); setExpiresAt('')
      await load()
    } catch {
      setError(t('create_error'))
    } finally { setSaving(false) }
  }

  async function revoke(k: KeyRow) {
    const ok = await confirmDialog({
      message: t('revoke_confirm').replace('{label}', k.label).replace('{name}', k.person_name),
      confirmLabel: t('revoke'),
      tone: 'danger',
    })
    if (!ok) return
    const res = await fetch(`/api/settings/api-keys/${k.id}/revoke`, { method: 'POST' })
    if (!res.ok) {
      const b = await res.json().catch(() => ({})) as { error?: string }
      setError(b.error ?? t('revoke_error'))
      return
    }
    await load()
  }

  async function copy() {
    if (!newKey) return
    try { await navigator.clipboard.writeText(newKey); setCopied(true) } catch { /* выделит вручную */ }
  }

  const inp: React.CSSProperties = {
    padding: '7px 10px', fontSize: 13, border: '1px solid var(--border-strong)', borderRadius: 8,
    background: 'var(--surface)', color: 'var(--text)', outline: 'none',
  }
  const card: React.CSSProperties = {
    background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 12, padding: 16,
  }

  const status = (k: KeyRow) => {
    if (k.revoked_at) return { text: t('status_revoked'), color: 'var(--danger)', bg: 'var(--danger-tint)' }
    if (!isActive(k)) return { text: t('status_expired'), color: 'var(--text-muted)', bg: 'var(--surface-2)' }
    return { text: t('status_active'), color: 'var(--success)', bg: 'var(--success-tint)' }
  }

  return (
    <div className="p-6 space-y-5">
      <ModuleHeader
        breadcrumb={[
          { label: tNav('home'), href: '/dashboard' },
          { label: tNav('settings'), href: '/dashboard/settings' },
          { label: t('title') },
        ]} module="settings" title={t('title')} subtitle={t('subtitle')} />

      <div style={{ fontSize: 12.5, color: 'var(--text-muted)', background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 12px', lineHeight: 1.6 }}>
        {t('rules')}
      </div>

      {error && (
        <div style={{ padding: 12, background: 'var(--danger-tint)', color: 'var(--danger)', borderRadius: 8, fontSize: 13 }}>{error}</div>
      )}

      {newKey && (
        <div style={{ ...card, borderColor: 'var(--warn)', background: 'var(--warn-tint)', display: 'grid', gap: 8 }}>
          <p style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>{t('new_key_title')}</p>
          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text)' }}>{t('new_key_hint')}</p>
          <code dir="ltr" style={{ fontSize: 13, padding: '8px 10px', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, overflowWrap: 'anywhere', userSelect: 'all' }}>{newKey}</code>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button variant="primary" onClick={copy}>{copied ? t('copied') : t('copy')}</Button>
            <Button onClick={() => setNewKey(null)}>{t('done')}</Button>
          </div>
        </div>
      )}

      <div style={{ ...card, display: 'grid', gap: 12 }}>
        <p style={{ margin: 0, fontSize: 14, fontWeight: 600, color: 'var(--text)' }}>{t('create_title')}</p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'end' }}>
          <label style={{ display: 'grid', gap: 4, minWidth: 220 }}>
            <span style={{ fontSize: 12, color: 'var(--text)' }}>{t('person')}</span>
            <select value={personId} onChange={e => setPersonId(e.target.value)} style={inp}>
              <option value="">{t('choose_person')}</option>
              {users.map(u => (
                <option key={u.person_id} value={u.person_id}>{u.hebrew_name || u.full_name}</option>
              ))}
            </select>
          </label>
          <label style={{ display: 'grid', gap: 4, flex: 1, minWidth: 220 }}>
            <span style={{ fontSize: 12, color: 'var(--text)' }}>{t('label')}</span>
            <input value={label} onChange={e => setLabel(e.target.value)} placeholder={t('label_placeholder')} maxLength={200} style={inp} />
          </label>
          <label style={{ display: 'grid', gap: 4 }}>
            <span style={{ fontSize: 12, color: 'var(--text)' }}>{t('expires')}</span>
            <input type="date" value={expiresAt} onChange={e => setExpiresAt(e.target.value)} style={inp} />
          </label>
        </div>
        <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13, color: 'var(--text)', cursor: 'pointer' }}>
          <input type="checkbox" checked={canWrite} onChange={e => setCanWrite(e.target.checked)} style={{ marginTop: 3 }} />
          <span>
            <span style={{ fontWeight: 600 }}>{t('can_write')}</span>
            <span style={{ display: 'block', fontSize: 12, color: 'var(--text-muted)' }}>{t('can_write_hint')}</span>
          </span>
        </label>
        <div>
          <Button variant="primary" onClick={create} disabled={saving}>{saving ? t('creating') : t('create')}</Button>
        </div>
      </div>

      {loading && keys.length === 0 ? <SkeletonRows rows={4} /> : keys.length === 0 ? (
        <EmptyState text={t('empty')} />
      ) : (
        <div style={{ display: 'grid', gap: 8 }}>
          {keys.map(k => {
            const st = status(k)
            const active = isActive(k)
            const until = validUntil(k)
            return (
              <div key={k.id} style={{ ...card, display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'grid', gap: 4, minWidth: 0 }}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)' }}>{k.label}</span>
                    <span style={{ fontSize: 11.5, fontWeight: 600, padding: '2px 8px', borderRadius: 999, color: st.color, background: st.bg }}>{st.text}</span>
                    <span style={{ fontSize: 11.5, padding: '2px 8px', borderRadius: 999, color: 'var(--text-muted)', background: 'var(--surface-2)' }}>
                      {k.kind === 'claude' ? t('kind_claude') : k.can_write ? t('kind_write') : t('kind_read')}
                    </span>
                  </div>
                  <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                    {k.person_name} · <code dir="ltr">{k.key_prefix}…</code>
                  </span>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    {t('created_at')}: {fmt(k.created_at)} · {t('last_used')}: {k.last_used_at ? fmt(k.last_used_at) : t('never')}
                    {until ? ` · ${t('expires')}: ${fmt(until)}` : ''}
                  </span>
                </div>
                {active && <Button variant="danger" onClick={() => revoke(k)}>{t('revoke')}</Button>}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
