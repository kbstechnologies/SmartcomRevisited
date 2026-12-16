import { describe, expect, it } from 'vitest'
import {
  QuickConnectSchema,
  formatQuickTarget,
  isQuickProfileId,
  parseQuickTarget,
  rememberQuickTarget,
} from './quick-connect'

describe('parseQuickTarget', () => {
  it('reads a plain host', () => {
    expect(parseQuickTarget('core1.example.net')).toEqual({ host: 'core1.example.net' })
  })
  it('reads user@host:port', () => {
    expect(parseQuickTarget(' admin@10.0.0.5:2222 ')).toEqual({
      host: '10.0.0.5',
      port: 2222,
      username: 'admin',
    })
  })
  it('reads user@host without a port', () => {
    expect(parseQuickTarget('root@sbc1')).toEqual({ host: 'sbc1', username: 'root' })
  })
  it('reads host:port without a user', () => {
    expect(parseQuickTarget('sbc1:22')).toEqual({ host: 'sbc1', port: 22 })
  })
  it('reads bracketed IPv6 with and without a port', () => {
    expect(parseQuickTarget('root@[fe80::1]:2222')).toEqual({
      host: 'fe80::1',
      port: 2222,
      username: 'root',
    })
    expect(parseQuickTarget('[2001:db8::5]')).toEqual({ host: '2001:db8::5' })
  })
  it('takes unbracketed IPv6 whole as the host', () => {
    expect(parseQuickTarget('2001:db8::5')).toEqual({ host: '2001:db8::5' })
  })
  it('keeps an @ inside the username', () => {
    expect(parseQuickTarget('me@corp@jump1')).toEqual({ host: 'jump1', username: 'me@corp' })
  })
  it('rejects junk', () => {
    for (const bad of ['', '   ', '@host', 'user@', 'host:', 'host:abc', 'host:70000', 'host:0', 'a b', '[fe80::1', '[::1]x', 'ho$t']) {
      expect(parseQuickTarget(bad), bad).toBeNull()
    }
  })
})

describe('formatQuickTarget', () => {
  it('round-trips and omits the default port', () => {
    expect(formatQuickTarget({ host: 'sbc1', port: 22, username: 'root' })).toBe('root@sbc1')
    expect(formatQuickTarget({ host: 'fe80::1', port: 2222, username: 'root' })).toBe('root@[fe80::1]:2222')
    expect(parseQuickTarget(formatQuickTarget({ host: 'fe80::1', port: 2222, username: 'root' }))).toEqual({
      host: 'fe80::1',
      port: 2222,
      username: 'root',
    })
  })
})

describe('rememberQuickTarget', () => {
  it('moves a repeat to the front and caps the list at 10', () => {
    const list = Array.from({ length: 10 }, (_, i) => `u@h${i}`)
    const next = rememberQuickTarget(list, 'u@h5')
    expect(next[0]).toBe('u@h5')
    expect(next).toHaveLength(10)
    expect(next.filter((x) => x === 'u@h5')).toHaveLength(1)
    expect(rememberQuickTarget(list, 'u@new')).toHaveLength(10)
  })
})

describe('QuickConnectSchema', () => {
  it('defaults port and auth', () => {
    expect(QuickConnectSchema.parse({ host: 'h', username: 'u' })).toMatchObject({
      port: 22,
      authMethod: 'password',
    })
  })
  it('requires a key for key auth', () => {
    expect(QuickConnectSchema.safeParse({ host: 'h', username: 'u', authMethod: 'key' }).success).toBe(false)
    expect(
      QuickConnectSchema.safeParse({ host: 'h', username: 'u', authMethod: 'key', keyId: 'k1' }).success
    ).toBe(true)
  })
  it('rejects fields outside the SSH set', () => {
    expect(
      QuickConnectSchema.safeParse({ host: 'h', username: 'u', shellCommand: 'cmd.exe' }).success
    ).toBe(false)
  })
})

describe('isQuickProfileId', () => {
  it('matches only the quick prefix', () => {
    expect(isQuickProfileId('quick:abc')).toBe(true)
    expect(isQuickProfileId('abc')).toBe(false)
    expect(isQuickProfileId(undefined)).toBe(false)
  })
})
