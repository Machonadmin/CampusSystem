'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/Button'
import { useTranslations } from '@/lib/i18n/LanguageContext'

/** «אישור» / «ביטול» на странице входа Claude: сервер возвращает адрес в Claude. */
export default function ConsentButtons({ params }: { params: string }) {
  const t = useTranslations('oauth')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function answer(approve: boolean) {
    setBusy(true); setError(null)
    try {
      const res = await fetch('/api/oauth-consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ params, approve }),
      })
      const b = await res.json().catch(() => ({})) as { redirect?: string; error?: string }
      if (!res.ok || !b.redirect) {
        setError(b.error === 'no_permission' ? t('no_permission') : t('failed'))
        setBusy(false)
        return
      }
      window.location.assign(b.redirect)
    } catch {
      setError(t('failed'))
      setBusy(false)
    }
  }

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      {error && <p style={{ margin: 0, fontSize: 13, color: 'var(--danger)' }}>{error}</p>}
      <div style={{ display: 'flex', gap: 10 }}>
        <Button variant="primary" onClick={() => answer(true)} disabled={busy}>{t('approve')}</Button>
        <Button onClick={() => answer(false)} disabled={busy}>{t('cancel')}</Button>
      </div>
    </div>
  )
}
