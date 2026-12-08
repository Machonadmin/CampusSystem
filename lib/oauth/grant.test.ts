import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createServerClient: () => ({}) }))

import { connectionLabel } from './grant'

describe('connectionLabel', () => {
  it('names the assistant, adding the client name only when it differs', () => {
    expect(connectionLabel('ChatGPT', 'ChatGPT')).toBe('ChatGPT')
    expect(connectionLabel('Claude', 'Claude')).toBe('Claude')
    expect(connectionLabel('Claude', null)).toBe('Claude')
    expect(connectionLabel('ChatGPT', 'My school app')).toBe('ChatGPT (My school app)')
    expect(connectionLabel('Claude', 'x'.repeat(200))).toHaveLength('Claude ()'.length + 80)
  })
})
