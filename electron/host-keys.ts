import { createHash, createHmac, timingSafeEqual } from 'crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'

/**
 * SSH host identity checking.
 *
 * ssh2 accepts any host key unless it is given a `hostVerifier`, so without
 * this every connection would trust whoever answered. A host is trusted when
 * its key is in our own store or in the user's OpenSSH `known_hosts`. Anything
 * else is a question for the operator, and a refusal when there is no operator
 * to ask (monitoring, schedules, the API).
 *
 * Hosts are filed under an identity, not an address: an AWS instance reached
 * through Session Manager is `aws:<region>:<instance id>`, because the address
 * of the tunnel says nothing about which machine is at the far end.
 */

export interface KnownHostKey {
  hostId: string
  type: string
  /** The raw key blob, base64, as it appears in `known_hosts`. */
  key: string
  fingerprint: string
  addedAt: string
}

export type HostKeyStatus =
  | 'trusted'
  /** Never seen this host. */
  | 'new'
  /** Known host, same kind of key, different key. The classic warning. */
  | 'changed'
  /** Known host answering with a kind of key we have not seen from it. */
  | 'new-type'
  /** Marked `@revoked` in known_hosts. Never accepted. */
  | 'revoked'

export interface HostKeyCheck {
  status: HostKeyStatus
  hostId: string
  type: string
  fingerprint: string
  /** What is on file for this host, for the warning. */
  known: Array<{ type: string; fingerprint: string }>
}

/** Asks the operator. Resolves true only on an explicit yes. */
export type HostKeyPrompt = (check: HostKeyCheck) => Promise<boolean>

export function hostIdentity(host: string, port = 22): string {
  const name = host.trim().toLowerCase()
  return port === 22 ? name : `[${name}]:${port}`
}

/** `SHA256:…` exactly as OpenSSH prints it, so the two can be compared. */
export function keyFingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
}

/** The algorithm name at the front of an SSH key blob. */
export function keyType(key: Buffer): string {
  if (key.length < 4) return 'unknown'
  const length = key.readUInt32BE(0)
  if (length === 0 || length > 64 || key.length < 4 + length) return 'unknown'
  return key.toString('latin1', 4, 4 + length)
}

const wildcard = (pattern: string): RegExp =>
  new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')}$`,
    'i'
  )

function hostFieldMatches(field: string, hostId: string): boolean {
  if (field.startsWith('|1|')) {
    const [, , salt, digest] = field.split('|')
    if (!salt || !digest) return false
    const actual = createHmac('sha1', Buffer.from(salt, 'base64')).update(hostId).digest()
    const expected = Buffer.from(digest, 'base64')
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  }

  let matched = false
  for (const pattern of field.split(',')) {
    const negated = pattern.startsWith('!')
    if (!wildcard(negated ? pattern.slice(1) : pattern).test(hostId)) continue
    // One negated match rules the line out whatever else is on it.
    if (negated) return false
    matched = true
  }
  return matched
}

/** The keys an OpenSSH `known_hosts` file holds for one host. */
export function parseKnownHosts(
  text: string,
  hostId: string
): Array<{ type: string; key: string; revoked: boolean }> {
  const found: Array<{ type: string; key: string; revoked: boolean }> = []

  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (!parts[0] || parts[0].startsWith('#')) continue

    const marker = parts[0].startsWith('@') ? parts.shift() : undefined
    // A certificate authority line vouches for certificates, not for this key.
    if (marker && marker !== '@revoked') continue

    const [hosts, type, key] = parts
    if (!hosts || !type || !key || !hostFieldMatches(hosts, hostId)) continue
    found.push({ type, key, revoked: marker === '@revoked' })
  }

  return found
}

export class HostKeyStore {
  constructor(
    private readonly storePath: string,
    /** The user's OpenSSH file. Read, never written. */
    private readonly knownHostsPath?: string
  ) {}

  list(): KnownHostKey[] {
    if (!existsSync(this.storePath)) return []

    // An unreadable store must not read as "no hosts known": that would turn
    // a changed-key warning into an ordinary first-connection question.
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.storePath, 'utf8'))
    } catch (error) {
      throw new Error(
        `The saved host keys in ${this.storePath} could not be read: ` +
          `${error instanceof Error ? error.message : error}. Restore or remove that file.`
      )
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`The saved host keys in ${this.storePath} are not in the expected format.`)
    }
    return parsed as KnownHostKey[]
  }

  private save(entries: KnownHostKey[]) {
    const temp = `${this.storePath}.tmp`
    writeFileSync(temp, JSON.stringify(entries, null, 2), { mode: 0o600 })
    renameSync(temp, this.storePath)
  }

  check(hostId: string, key: Buffer): HostKeyCheck {
    const type = keyType(key)
    const encoded = key.toString('base64')
    const own = this.list().filter((entry) => entry.hostId === hostId)

    let openssh: ReturnType<typeof parseKnownHosts> = []
    if (this.knownHostsPath && existsSync(this.knownHostsPath)) {
      openssh = parseKnownHosts(readFileSync(this.knownHostsPath, 'utf8'), hostId)
    }

    const live = openssh.filter((entry) => !entry.revoked)
    // Our own record is the later decision, so once a host is in it, an old
    // line in known_hosts no longer vouches for a different key.
    const trusted = own.length > 0 ? own : live

    const result = (status: HostKeyStatus): HostKeyCheck => ({
      status,
      hostId,
      type,
      fingerprint: keyFingerprint(key),
      known: trusted.map((entry) => ({
        type: entry.type,
        fingerprint: keyFingerprint(Buffer.from(entry.key, 'base64')),
      })),
    })

    if (openssh.some((entry) => entry.revoked && entry.key === encoded)) return result('revoked')
    if (trusted.some((entry) => entry.key === encoded)) return result('trusted')
    if (trusted.length === 0) return result('new')
    return result(trusted.some((entry) => entry.type === type) ? 'changed' : 'new-type')
  }

  /** Records a key, replacing any other of the same type for that host. */
  trust(hostId: string, key: Buffer) {
    const type = keyType(key)
    this.save([
      ...this.list().filter((entry) => !(entry.hostId === hostId && entry.type === type)),
      {
        hostId,
        type,
        key: key.toString('base64'),
        fingerprint: keyFingerprint(key),
        addedAt: new Date().toISOString(),
      },
    ])
  }

  forget(hostId: string): boolean {
    const entries = this.list()
    const kept = entries.filter((entry) => entry.hostId !== hostId)
    if (kept.length === entries.length) return false
    this.save(kept)
    return true
  }
}

/** Why a connection was refused, in words that say what to do about it. */
export function describeRefusal(check: HostKeyCheck, asked: boolean): string {
  const presented = `${check.type} ${check.fingerprint}`
  switch (check.status) {
    case 'revoked':
      return `${check.hostId} presented a key marked as revoked in known_hosts (${presented}). Not connecting.`
    case 'new':
      return asked
        ? `The host key for ${check.hostId} was not accepted (${presented}).`
        : `${check.hostId} has not been connected to before, so its identity is unconfirmed (${presented}). Connect to it once yourself to accept its key.`
    default:
      return (
        `The identity of ${check.hostId} has changed: it presented ${presented}, which does not match the key on file. ` +
        'It may have been reinstalled, or something may be intercepting the connection. Not connecting.'
      )
  }
}

export interface HostVerifierOptions {
  /** Absent means nobody can be asked, so anything not already trusted is refused. */
  prompt?: HostKeyPrompt
  onRefused?: (message: string) => void
  /** Lets the caller stop its connect timer while a person is deciding. */
  onPrompt?: (waiting: boolean) => void
}

/** The function ssh2 calls with the raw host key during the handshake. */
export function createHostVerifier(
  store: HostKeyStore,
  hostId: string,
  options: HostVerifierOptions = {}
): (key: Buffer, verify: (valid: boolean) => void) => void {
  const decide = async (key: Buffer): Promise<boolean> => {
    const check = store.check(hostId, key)
    if (check.status === 'trusted') return true

    const canAsk = Boolean(options.prompt) && check.status !== 'revoked'
    if (canAsk) {
      options.onPrompt?.(true)
      try {
        if (await options.prompt!(check)) {
          store.trust(hostId, key)
          return true
        }
      } finally {
        options.onPrompt?.(false)
      }
    }

    options.onRefused?.(describeRefusal(check, canAsk))
    return false
  }

  return (key, verify) => {
    decide(key).then(verify, (error) => {
      // A store that cannot be read or written is a refusal, never a pass.
      options.onRefused?.(error instanceof Error ? error.message : String(error))
      verify(false)
    })
  }
}
