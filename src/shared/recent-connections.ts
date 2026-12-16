/**
 * Recent connections: the hosts opened lately, saved or quick, so one click
 * opens them again.
 *
 * Kept in the renderer's localStorage, like the panel width: it is a
 * convenience for this machine, not data worth a migration. It never holds a
 * password or passphrase. A quick entry that needs one (password auth, or a
 * key file that may be encrypted) reopens the Quick Connect dialog filled in,
 * so the secret is typed again; agent and managed-key entries connect at once.
 */
import { formatQuickTarget, isQuickProfileId } from './quick-connect'

export const RECENT_CONNECTIONS_KEY = 'smartcom.recentConnections'
/** The list Quick Connect kept before this one existed: `user@host:port` strings. */
export const LEGACY_QUICK_RECENT_KEY = 'smartcom.quickConnectRecent'
export const RECENT_CONNECTIONS_LIMIT = 15

export interface RecentSaved {
  kind: 'saved'
  profileId: string
  /** The connection's name when it was opened; the live name wins if it still exists. */
  label: string
  at: number
}

export interface RecentQuick {
  kind: 'quick'
  host: string
  port: number
  username: string
  authMethod: 'password' | 'key' | 'agent'
  keyId?: string
  keyPath?: string
  at: number
}

export type RecentConnection = RecentSaved | RecentQuick

/** Same host twice is one entry: saved by profile id, quick by target + auth. */
export function recentKey(entry: RecentConnection): string {
  if (entry.kind === 'saved') return `saved:${entry.profileId}`
  return `quick:${formatQuickTarget(entry)}|${entry.authMethod}|${entry.keyId ?? ''}|${entry.keyPath ?? ''}`
}

/** Puts `entry` first, drops its older copy and trims to the limit. */
export function recordRecent(list: RecentConnection[], entry: RecentConnection): RecentConnection[] {
  const key = recentKey(entry)
  return [entry, ...list.filter((item) => recentKey(item) !== key)].slice(0, RECENT_CONNECTIONS_LIMIT)
}

export function removeRecent(list: RecentConnection[], key: string): RecentConnection[] {
  return list.filter((item) => recentKey(item) !== key)
}

/** Whether one click can open it, or the dialog must ask for a secret first. */
export function needsSecret(entry: RecentConnection): boolean {
  if (entry.kind === 'saved') return false
  return entry.authMethod === 'password' || (entry.authMethod === 'key' && !entry.keyId)
}

/** Display text: the saved name, or `user@host:port`. */
export function recentLabel(entry: RecentConnection, liveName?: string): string {
  if (entry.kind === 'saved') return liveName || entry.label
  return formatQuickTarget(entry)
}

/** Records a saved connection, unless the id is a quick session's synthetic one. */
export function savedEntry(profileId: string, label: string, at = Date.now()): RecentSaved | null {
  if (!profileId || isQuickProfileId(profileId)) return null
  return { kind: 'saved', profileId, label, at }
}

const str = (value: unknown): value is string => typeof value === 'string' && value.length > 0

/**
 * Reads what was stored, keeping only well-formed entries and never anything
 * named like a secret, even if an older build or a hand edit put one there.
 */
export function parseRecent(raw: unknown): RecentConnection[] {
  if (!Array.isArray(raw)) return []
  const out: RecentConnection[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const value = item as Record<string, unknown>
    const at = typeof value.at === 'number' ? value.at : 0
    if (value.kind === 'saved' && str(value.profileId) && !isQuickProfileId(value.profileId)) {
      out.push({ kind: 'saved', profileId: value.profileId, label: str(value.label) ? value.label : value.profileId, at })
    } else if (value.kind === 'quick' && str(value.host)) {
      const auth = value.authMethod === 'key' || value.authMethod === 'agent' ? value.authMethod : 'password'
      const port = typeof value.port === 'number' && value.port >= 1 && value.port <= 65535 ? value.port : 22
      const entry: RecentQuick = {
        kind: 'quick',
        host: value.host,
        port,
        username: typeof value.username === 'string' ? value.username : '',
        authMethod: auth,
        at,
      }
      if (str(value.keyId)) entry.keyId = value.keyId
      if (str(value.keyPath)) entry.keyPath = value.keyPath
      out.push(entry)
    }
  }
  return out.slice(0, RECENT_CONNECTIONS_LIMIT)
}

/** Turns the old Quick Connect strings into quick entries (password auth, no time). */
export function fromLegacyQuick(
  list: unknown,
  parse: (text: string) => { host: string; port?: number; username?: string } | null
): RecentQuick[] {
  if (!Array.isArray(list)) return []
  const out: RecentQuick[] = []
  for (const text of list) {
    if (typeof text !== 'string') continue
    const target = parse(text)
    if (!target) continue
    out.push({
      kind: 'quick',
      host: target.host,
      port: target.port ?? 22,
      username: target.username ?? '',
      authMethod: 'password',
      at: 0,
    })
  }
  return out
}

/** "just now", "5 min ago", "3 h ago", "2 d ago" — or empty for unknown times. */
export function relativeTime(at: number, now = Date.now()): string {
  if (!at) return ''
  const minutes = Math.floor((now - at) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  return `${Math.floor(hours / 24)} d ago`
}
