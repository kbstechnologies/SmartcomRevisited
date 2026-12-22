import type { Client } from 'ssh2'
import type { Profile } from '../src/shared/types'

/**
 * Connections made in the background: for health checks, file jobs, schedules
 * and the API. They are shared, so ten checks on one server are one sign-in,
 * and they close by themselves once nothing has used them for a while.
 */

export interface PooledConnection {
  client: Client
  close: () => void
}

export interface PoolDeps {
  getProfile: (id: string) => Profile | null
  open: (profile: Profile, options: { interactive: boolean }) => Promise<PooledConnection>
  /** The client of a terminal already open to this server, to save a sign-in. */
  live: (profile: Profile) => Client | undefined
  /** Whether repeating a failure could help. A rejected password cannot. */
  isFinal: (error: unknown) => boolean
  onConnected?: (profileId: string) => void
  idleMs?: number
}

interface Entry {
  key: string
  opening: Promise<PooledConnection>
  users: number
  timer?: NodeJS.Timeout
}

/** What a connection depends on: when it changes, so must the connection. */
const keyOf = (profile: Profile): string =>
  JSON.stringify([
    profile.host,
    profile.port,
    profile.username,
    profile.authMethod,
    profile.keyId,
    profile.keyPath,
    profile.route,
  ])

/** An earlier sign-in was rejected, so this one was not attempted. */
export class SignInBlockedError extends Error {}

export class ConnectionPool {
  private readonly entries = new Map<string, Entry>()
  /**
   * Servers that rejected us, not tried again unattended until something
   * changes. A check every minute with a bad password locks the account.
   */
  private readonly blocked = new Map<string, { key: string; message: string }>()

  constructor(private readonly deps: PoolDeps) {}

  /** Lends a connected client to `work`. Channels opened on it are the caller's to close. */
  async use<T>(
    profileId: string,
    options: { interactive: boolean },
    work: (client: Client, profile: Profile) => Promise<T>
  ): Promise<T> {
    const profile = this.deps.getProfile(profileId)
    if (!profile) throw new Error('That connection no longer exists')
    if (profile.transport !== 'ssh') throw new Error(`"${profile.name}" is not an SSH connection`)

    const live = this.deps.live(profile)
    if (live) return work(live, profile)

    const key = keyOf(profile)
    const block = this.blocked.get(profileId)
    if (block && !options.interactive) {
      if (block.key === key) throw new SignInBlockedError(block.message)
      this.blocked.delete(profileId)
    }

    let entry = this.entries.get(profileId)
    if (entry && entry.key !== key) {
      this.drop(profileId, entry)
      entry = undefined
    }
    entry ??= this.dial(profileId, profile, key, options)

    entry.users++
    clearTimeout(entry.timer)
    try {
      const { client } = await entry.opening
      return await work(client, profile)
    } finally {
      entry.users--
      this.scheduleClose(profileId, entry)
    }
  }

  private dial(
    profileId: string,
    profile: Profile,
    key: string,
    options: { interactive: boolean }
  ): Entry {
    const opening = this.deps.open(profile, options)
    const entry: Entry = { key, opening, users: 0 }
    this.entries.set(profileId, entry)

    opening.then(
      ({ client }) => {
        this.blocked.delete(profileId)
        this.deps.onConnected?.(profileId)
        client.once('close', () => this.drop(profileId, entry))
      },
      (error: unknown) => {
        if (this.entries.get(profileId) === entry) this.entries.delete(profileId)
        if (this.deps.isFinal(error)) {
          const reason = error instanceof Error ? error.message : String(error)
          this.blocked.set(profileId, {
            key,
            message: `${reason} Connect to "${profile.name}" yourself to try again.`,
          })
        }
      }
    )
    return entry
  }

  /** Called when a person has connected, or changed the password. */
  unblock(profileId: string) {
    this.blocked.delete(profileId)
  }

  private scheduleClose(profileId: string, entry: Entry) {
    if (entry.users > 0) return
    clearTimeout(entry.timer)
    entry.timer = setTimeout(() => this.drop(profileId, entry), this.deps.idleMs ?? 120_000)
    // Never the reason the app stays running.
    entry.timer.unref?.()
  }

  private drop(profileId: string, entry: Entry) {
    clearTimeout(entry.timer)
    if (this.entries.get(profileId) === entry) this.entries.delete(profileId)
    entry.opening.then(
      ({ close }) => close(),
      () => undefined
    )
  }

  closeAll() {
    for (const [profileId, entry] of [...this.entries]) this.drop(profileId, entry)
  }
}
