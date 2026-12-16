import { describe, expect, it } from 'vitest'
import { parseQuickTarget } from './quick-connect'
import {
  RECENT_CONNECTIONS_LIMIT,
  fromLegacyQuick,
  needsSecret,
  parseRecent,
  recentKey,
  recentLabel,
  recordRecent,
  relativeTime,
  removeRecent,
  savedEntry,
  type RecentConnection,
  type RecentQuick,
} from './recent-connections'

const quick = (host: string, extra: Partial<RecentQuick> = {}): RecentQuick => ({
  kind: 'quick',
  host,
  port: 22,
  username: 'admin',
  authMethod: 'password',
  at: 1,
  ...extra,
})

describe('recordRecent', () => {
  it('puts the newest first and drops the older copy', () => {
    const a = savedEntry('p1', 'Core 1', 1)!
    const b = quick('10.0.0.5')
    const list = recordRecent(recordRecent([], a), b)
    const again = recordRecent(list, { ...a, at: 5 })
    expect(again.map(recentKey)).toEqual(['saved:p1', recentKey(b)])
    expect(again[0].at).toBe(5)
  })
  it('keeps the same host with different auth as two entries', () => {
    const list = recordRecent([quick('h')], quick('h', { authMethod: 'agent' }))
    expect(list).toHaveLength(2)
  })
  it('trims to the limit', () => {
    let list: RecentConnection[] = []
    for (let i = 0; i < RECENT_CONNECTIONS_LIMIT + 5; i++) list = recordRecent(list, quick(`h${i}`))
    expect(list).toHaveLength(RECENT_CONNECTIONS_LIMIT)
    expect((list[0] as RecentQuick).host).toBe(`h${RECENT_CONNECTIONS_LIMIT + 4}`)
  })
  it('removes by key', () => {
    const list = [quick('a'), quick('b')]
    expect(removeRecent(list, recentKey(list[0]))).toEqual([list[1]])
  })
})

describe('savedEntry', () => {
  it('ignores quick sessions and empty ids', () => {
    expect(savedEntry('quick:123', 'x')).toBeNull()
    expect(savedEntry('', 'x')).toBeNull()
    expect(savedEntry('p1', 'Core', 7)).toEqual({ kind: 'saved', profileId: 'p1', label: 'Core', at: 7 })
  })
})

describe('needsSecret', () => {
  it('asks for password and key-file entries only', () => {
    expect(needsSecret(savedEntry('p', 'x')!)).toBe(false)
    expect(needsSecret(quick('h'))).toBe(true)
    expect(needsSecret(quick('h', { authMethod: 'key', keyPath: '/k' }))).toBe(true)
    expect(needsSecret(quick('h', { authMethod: 'key', keyId: 'k1' }))).toBe(false)
    expect(needsSecret(quick('h', { authMethod: 'agent' }))).toBe(false)
  })
})

describe('parseRecent', () => {
  it('keeps good entries and never carries a secret through', () => {
    const parsed = parseRecent([
      { kind: 'saved', profileId: 'p1', label: 'Core', at: 3, password: 'nope' },
      { kind: 'quick', host: 'h', port: 2222, username: 'u', authMethod: 'agent', secret: 'nope', at: 2 },
      { kind: 'saved', profileId: 'quick:abc' },
      { kind: 'quick' },
      'junk',
      null,
    ])
    expect(parsed).toEqual([
      { kind: 'saved', profileId: 'p1', label: 'Core', at: 3 },
      { kind: 'quick', host: 'h', port: 2222, username: 'u', authMethod: 'agent', at: 2 },
    ])
    expect(JSON.stringify(parsed)).not.toContain('nope')
  })
  it('returns empty for anything that is not a list', () => {
    expect(parseRecent(null)).toEqual([])
    expect(parseRecent({})).toEqual([])
  })
})

describe('fromLegacyQuick', () => {
  it('turns the old strings into password entries', () => {
    expect(fromLegacyQuick(['root@sbc1:2222', 'bad host', 5], parseQuickTarget)).toEqual([
      { kind: 'quick', host: 'sbc1', port: 2222, username: 'root', authMethod: 'password', at: 0 },
    ])
  })
})

describe('labels and times', () => {
  it('prefers the live name for saved entries', () => {
    expect(recentLabel(savedEntry('p', 'Old')!, 'New')).toBe('New')
    expect(recentLabel(savedEntry('p', 'Old')!)).toBe('Old')
    expect(recentLabel(quick('10.0.0.5', { port: 2222 }))).toBe('admin@10.0.0.5:2222')
  })
  it('formats relative times', () => {
    const now = 10 * 24 * 3600 * 1000
    expect(relativeTime(0, now)).toBe('')
    expect(relativeTime(now - 10_000, now)).toBe('just now')
    expect(relativeTime(now - 5 * 60000, now)).toBe('5 min ago')
    expect(relativeTime(now - 3 * 3600000, now)).toBe('3 h ago')
    expect(relativeTime(now - 2 * 86400000, now)).toBe('2 d ago')
  })
})
