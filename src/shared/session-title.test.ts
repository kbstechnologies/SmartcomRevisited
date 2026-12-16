import { describe, expect, it } from 'vitest'
import { MAX_SESSION_TITLE, normalizeSessionTitle, sessionLabel } from './session-title'

describe('normalizeSessionTitle', () => {
  it('keeps an ordinary title as typed', () => {
    expect(normalizeSessionTitle('core-sw1 — UPGRADING')).toBe('core-sw1 — UPGRADING')
  })

  it('treats empty or blank as "back to the connection name"', () => {
    expect(normalizeSessionTitle('')).toBeUndefined()
    expect(normalizeSessionTitle('   ')).toBeUndefined()
    expect(normalizeSessionTitle(undefined)).toBeUndefined()
    expect(normalizeSessionTitle(null)).toBeUndefined()
  })

  it('drops control characters and collapses whitespace from captured output', () => {
    expect(normalizeSessionTitle('\u001b[1mSN 12345\u001b[0m\r\n')).toBe('SN 12345')
    expect(normalizeSessionTitle('a\tb\n\nc')).toBe('a b c')
  })

  it('caps a long title so it stays a tab label', () => {
    const out = normalizeSessionTitle('x'.repeat(500))!
    expect(out.length).toBe(MAX_SESSION_TITLE)
    expect(out.endsWith('…')).toBe(true)
  })
})

describe('sessionLabel', () => {
  it('shows the button-set title when there is one', () => {
    expect(sessionLabel({ profileName: 'core-sw1', title: 'UPGRADING' })).toBe('UPGRADING')
  })

  it('falls back to the connection name', () => {
    expect(sessionLabel({ profileName: 'core-sw1' })).toBe('core-sw1')
    expect(sessionLabel({ profileName: 'core-sw1', title: '' })).toBe('core-sw1')
  })
})
