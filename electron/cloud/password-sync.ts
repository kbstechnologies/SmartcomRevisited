/**
 * Per-user cloud sync of password-manager entries (SmartCom 1.8.3).
 *
 * Nathan, 2026-12-12: "sync by the user in a hashed way", no reveal and no
 * copy. Each entry becomes one item in the user's SmartCom Cloud vault:
 *
 *   - item id   `pw_<base64url(name)>`  (fits the server's [A-Za-z0-9_-]{1,128})
 *   - label     the entry name (the server can see names, never values)
 *   - envelope  AES-GCM under the vault master key, client-side, holding
 *               `{name, username, note, password, updatedAt}`
 *
 * The OS keychain stays the runtime source: connections and buttons work
 * offline and with the vault locked. Sync runs only while the vault is
 * unlocked. Values travel main process → vault (encrypted) and back; none ever
 * reaches the renderer.
 *
 * Merge rules (newest wins, deletes propagate):
 *   - only remote, never synced here before → import
 *   - only remote, synced here before        → it was deleted here: delete remote
 *   - only local                              → push
 *   - both                                    → the newer `updatedAt` wins
 *   - remote tombstone, local not newer       → delete local
 */

export interface SyncedEntry {
  name: string
  username?: string
  note?: string
  updatedAt: string
}

export interface RemoteItemInfo {
  id: string
  deletedAt: string | null
}

export interface PasswordSyncDeps {
  listLocal(): SyncedEntry[]
  localValue(name: string): Promise<string | null>
  importLocal(entry: SyncedEntry, password: string): Promise<void>
  removeLocal(name: string): Promise<void>

  listRemote(): RemoteItemInfo[]
  /** Decrypted payload JSON, or null when the item will not decrypt. */
  readRemote(itemId: string): string | null
  putRemote(itemId: string, label: string, payload: string): Promise<void>
  removeRemote(itemId: string): Promise<void>

  /** Names present on both sides after the last successful sync. */
  getSyncedNames(): string[]
  setSyncedNames(names: string[]): void
}

export interface PasswordSyncResult {
  pushed: number
  pulled: number
  deletedLocal: number
  deletedRemote: number
  skipped: string[]
}

const PREFIX = 'pw_'

export function itemIdFor(name: string): string {
  return PREFIX + Buffer.from(name, 'utf8').toString('base64url')
}

export function nameFromItemId(itemId: string): string | null {
  if (!itemId.startsWith(PREFIX)) return null
  try {
    const name = Buffer.from(itemId.slice(PREFIX.length), 'base64url').toString('utf8')
    return itemIdFor(name) === itemId ? name : null
  } catch {
    return null
  }
}

interface Payload extends SyncedEntry {
  password: string
}

function parsePayload(text: string | null, expectedName: string): Payload | null {
  if (text === null) return null
  try {
    const value = JSON.parse(text) as Payload
    if (value?.name !== expectedName || typeof value.password !== 'string') return null
    if (typeof value.updatedAt !== 'string') return null
    return value
  } catch {
    return null
  }
}

const time = (iso: string | null | undefined): number => {
  const parsed = iso ? Date.parse(iso) : NaN
  return Number.isFinite(parsed) ? parsed : 0
}

export async function syncPasswords(deps: PasswordSyncDeps): Promise<PasswordSyncResult> {
  const result: PasswordSyncResult = { pushed: 0, pulled: 0, deletedLocal: 0, deletedRemote: 0, skipped: [] }
  const synced = new Set(deps.getSyncedNames())
  const local = new Map(deps.listLocal().map((entry) => [entry.name, entry]))
  const remote = new Map<string, RemoteItemInfo>()

  for (const item of deps.listRemote()) {
    const name = nameFromItemId(item.id)
    if (name !== null) remote.set(name, item)
  }

  const push = async (entry: SyncedEntry): Promise<boolean> => {
    const password = await deps.localValue(entry.name)
    if (password === null) {
      result.skipped.push(entry.name)
      return false
    }
    const payload: Payload = {
      name: entry.name,
      username: entry.username,
      note: entry.note,
      updatedAt: entry.updatedAt,
      password,
    }
    await deps.putRemote(itemIdFor(entry.name), entry.name, JSON.stringify(payload))
    result.pushed++
    return true
  }

  const present = new Set<string>()

  for (const [name, item] of remote) {
    const mine = local.get(name)

    if (item.deletedAt !== null) {
      // Deleted elsewhere. Only delete here if this copy is not newer than
      // the delete; a newer local edit brings the entry back.
      if (mine && time(mine.updatedAt) <= time(item.deletedAt)) {
        await deps.removeLocal(name)
        result.deletedLocal++
      } else if (mine) {
        if (await push(mine)) present.add(name)
      }
      continue
    }

    const theirs = parsePayload(deps.readRemote(item.id), name)
    if (theirs === null) {
      result.skipped.push(name)
      if (mine) present.add(name)
      continue
    }

    if (!mine) {
      if (synced.has(name)) {
        // Was here after the last sync and is gone now: deleted on this PC.
        await deps.removeRemote(item.id)
        result.deletedRemote++
      } else {
        await deps.importLocal(
          { name, username: theirs.username, note: theirs.note, updatedAt: theirs.updatedAt },
          theirs.password
        )
        result.pulled++
        present.add(name)
      }
      continue
    }

    const mineAt = time(mine.updatedAt)
    const theirsAt = time(theirs.updatedAt)
    if (theirsAt > mineAt) {
      await deps.importLocal(
        { name, username: theirs.username, note: theirs.note, updatedAt: theirs.updatedAt },
        theirs.password
      )
      result.pulled++
    } else if (mineAt > theirsAt) {
      await push(mine)
    }
    present.add(name)
  }

  for (const [name, entry] of local) {
    if (remote.has(name)) continue
    if (await push(entry)) present.add(name)
  }

  deps.setSyncedNames([...present].sort())
  return result
}
