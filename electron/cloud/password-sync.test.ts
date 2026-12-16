import { describe, it, expect } from 'vitest'
import {
  itemIdFor,
  nameFromItemId,
  syncPasswords,
  type PasswordSyncDeps,
  type SyncedEntry,
} from './password-sync'

/** One PC's keychain + metadata, and the (already decrypted) vault. */
function world(options: {
  local?: Array<SyncedEntry & { password: string }>
  remote?: Array<{ name: string; password: string; updatedAt: string; deletedAt?: string }>
  synced?: string[]
}) {
  const local = new Map((options.local ?? []).map((e) => [e.name, { ...e }]))
  const remote = new Map<string, { payload: string | null; deletedAt: string | null; label: string | null }>()
  for (const r of options.remote ?? []) {
    remote.set(itemIdFor(r.name), {
      payload: r.deletedAt ? null : JSON.stringify({ name: r.name, password: r.password, updatedAt: r.updatedAt }),
      deletedAt: r.deletedAt ?? null,
      label: r.deletedAt ? null : r.name,
    })
  }
  let synced = options.synced ?? []
  const sentLabels: string[] = []

  const deps: PasswordSyncDeps = {
    listLocal: () => [...local.values()].map(({ password: _p, ...meta }) => meta),
    localValue: async (name) => local.get(name)?.password ?? null,
    importLocal: async (entry, password) => {
      local.set(entry.name, { ...entry, password })
    },
    removeLocal: async (name) => {
      local.delete(name)
    },
    listRemote: () => [...remote.entries()].map(([id, item]) => ({ id, deletedAt: item.deletedAt })),
    readRemote: (id) => remote.get(id)?.payload ?? null,
    putRemote: async (id, label, payload) => {
      sentLabels.push(label)
      remote.set(id, { payload, deletedAt: null, label })
    },
    removeRemote: async (id) => {
      remote.set(id, { payload: null, deletedAt: new Date().toISOString(), label: null })
    },
    getSyncedNames: () => synced,
    setSyncedNames: (names) => {
      synced = names
    },
  }
  return { deps, local, remote, sentLabels, synced: () => synced }
}

const T1 = '2026-12-01T00:00:00.000Z'
const T2 = '2026-12-02T00:00:00.000Z'
const T3 = '2026-12-03T00:00:00.000Z'

describe('password sync item ids', () => {
  it('round-trips every valid entry name and fits the server pattern', () => {
    for (const name of ['SUDO_NKIRK', 'core.admin-2', '_x', 'A'.repeat(64)]) {
      const id = itemIdFor(name)
      expect(id).toMatch(/^[A-Za-z0-9_-]{1,128}$/)
      expect(nameFromItemId(id)).toBe(name)
    }
  })

  it('ignores vault items that are not password entries', () => {
    expect(nameFromItemId('host-key-17')).toBeNull()
  })
})

describe('syncPasswords', () => {
  it('pushes a local-only entry; the label is the name and never the password', async () => {
    const w = world({ local: [{ name: 'CORE', updatedAt: T1, password: 's3cret!!' }] })
    const result = await syncPasswords(w.deps)
    expect(result.pushed).toBe(1)
    expect(w.sentLabels).toEqual(['CORE'])
    expect(w.sentLabels.join()).not.toContain('s3cret')
    expect(w.synced()).toEqual(['CORE'])
  })

  it('imports a remote-only entry on a PC that never had it', async () => {
    const w = world({ remote: [{ name: 'CORE', password: 'pw1', updatedAt: T1 }] })
    const result = await syncPasswords(w.deps)
    expect(result.pulled).toBe(1)
    expect(w.local.get('CORE')?.password).toBe('pw1')
    expect(w.local.get('CORE')?.updatedAt).toBe(T1)
  })

  it('newest wins in both directions', async () => {
    const w = world({
      local: [
        { name: 'A', updatedAt: T1, password: 'old-a' },
        { name: 'B', updatedAt: T3, password: 'new-b' },
      ],
      remote: [
        { name: 'A', password: 'new-a', updatedAt: T2 },
        { name: 'B', password: 'old-b', updatedAt: T2 },
      ],
      synced: ['A', 'B'],
    })
    const result = await syncPasswords(w.deps)
    expect(result.pulled).toBe(1)
    expect(result.pushed).toBe(1)
    expect(w.local.get('A')?.password).toBe('new-a')
    expect(JSON.parse(w.remote.get(itemIdFor('B'))!.payload!).password).toBe('new-b')
  })

  it('a delete on this PC removes the entry from the cloud', async () => {
    const w = world({ remote: [{ name: 'GONE', password: 'x', updatedAt: T1 }], synced: ['GONE'] })
    const result = await syncPasswords(w.deps)
    expect(result.deletedRemote).toBe(1)
    expect(w.remote.get(itemIdFor('GONE'))?.deletedAt).not.toBeNull()
    expect(w.local.has('GONE')).toBe(false)
    expect(w.synced()).toEqual([])
  })

  it('a delete on another PC removes the entry here unless edited here since', async () => {
    const w = world({
      local: [
        { name: 'OLD', updatedAt: T1, password: 'x' },
        { name: 'EDITED', updatedAt: T3, password: 'y' },
      ],
      remote: [
        { name: 'OLD', password: '', updatedAt: T1, deletedAt: T2 },
        { name: 'EDITED', password: '', updatedAt: T1, deletedAt: T2 },
      ],
      synced: ['OLD', 'EDITED'],
    })
    const result = await syncPasswords(w.deps)
    expect(w.local.has('OLD')).toBe(false)
    expect(result.deletedLocal).toBe(1)
    expect(w.local.has('EDITED')).toBe(true)
    expect(w.remote.get(itemIdFor('EDITED'))?.deletedAt).toBeNull()
  })

  it('skips an item that will not decrypt rather than overwriting either side', async () => {
    const w = world({ local: [{ name: 'X', updatedAt: T1, password: 'keep' }] })
    w.remote.set(itemIdFor('X'), { payload: null, deletedAt: null, label: 'X' })
    const result = await syncPasswords(w.deps)
    expect(result.skipped).toEqual(['X'])
    expect(w.local.get('X')?.password).toBe('keep')
  })
})
