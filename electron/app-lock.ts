import { randomBytes, scrypt, timingSafeEqual } from 'crypto'
import { promisify } from 'util'
import type { LockState } from '../src/shared/access'

const derive = promisify(scrypt) as (
  passphrase: string,
  salt: Buffer,
  length: number
) => Promise<Buffer>

export interface AppLockDeps {
  secrets: {
    get: (account: string) => Promise<string | null>
    set: (account: string, value: string) => Promise<void>
    delete: (account: string) => Promise<void>
  }
  settings: {
    get: () => Partial<Pick<LockState, 'idleMinutes' | 'onScreenLock' | 'atStart'>> | null
    set: (value: Pick<LockState, 'idleMinutes' | 'onScreenLock' | 'atStart'>) => void
  }
  onChange: (state: LockState) => void
  now?: () => number
}

const ACCOUNT = 'app-lock'
const FREE_TRIES = 5

/**
 * Locks the windows. Terminals and schedules carry on; nothing can be seen or
 * done through a window until the passphrase is given. It guards a computer
 * left alone, not the data against somebody with the computer's own sign-in.
 */
export class AppLock {
  private locked = false
  private stored: { salt: string; hash: string } | null = null
  private failures = 0
  private waitUntil = 0

  constructor(private readonly deps: AppLockDeps) {}

  async load() {
    const text = await this.deps.secrets.get(ACCOUNT)
    this.stored = text ? JSON.parse(text) : null
    if (this.stored && this.state().atStart) this.lock()
  }

  get isLocked() {
    return this.locked
  }

  state(): LockState {
    const saved = this.deps.settings.get()
    return {
      configured: this.stored !== null,
      locked: this.locked,
      idleMinutes: saved?.idleMinutes ?? 15,
      onScreenLock: saved?.onScreenLock ?? true,
      atStart: saved?.atStart ?? false,
    }
  }

  configure(settings: Pick<LockState, 'idleMinutes' | 'onScreenLock' | 'atStart'>) {
    this.deps.settings.set(settings)
    this.deps.onChange(this.state())
  }

  private async matches(passphrase: string): Promise<boolean> {
    if (!this.stored) return true
    const now = this.deps.now?.() ?? Date.now()
    if (now < this.waitUntil) {
      throw new Error(`Too many tries. Wait ${Math.ceil((this.waitUntil - now) / 1000)} seconds.`)
    }
    const given = await derive(passphrase, Buffer.from(this.stored.salt, 'hex'), 32)
    if (timingSafeEqual(given, Buffer.from(this.stored.hash, 'hex'))) {
      this.failures = 0
      return true
    }
    this.failures++
    if (this.failures >= FREE_TRIES) {
      this.waitUntil = now + Math.min(300, 5 * 2 ** (this.failures - FREE_TRIES)) * 1000
    }
    return false
  }

  /** Sets, changes, or with an empty `next` removes the passphrase. */
  async setPassphrase(current: string, next: string) {
    if (!(await this.matches(current))) throw new Error('The current passphrase is not right')
    if (!next) {
      await this.deps.secrets.delete(ACCOUNT)
      this.stored = null
      this.locked = false
    } else {
      if (next.length < 6) throw new Error('Use at least six characters')
      const salt = randomBytes(16)
      const hash = await derive(next, salt, 32)
      const stored = { salt: salt.toString('hex'), hash: hash.toString('hex') }
      await this.deps.secrets.set(ACCOUNT, JSON.stringify(stored))
      this.stored = stored
    }
    this.deps.onChange(this.state())
  }

  lock() {
    if (!this.stored) throw new Error('Set a passphrase first, under Settings, Security')
    if (this.locked) return
    this.locked = true
    this.deps.onChange(this.state())
  }

  async unlock(passphrase: string) {
    if (!(await this.matches(passphrase))) throw new Error('That passphrase is not right')
    this.locked = false
    this.deps.onChange(this.state())
  }

  /** Called regularly with how long nobody has touched the computer. */
  idle(seconds: number) {
    const { idleMinutes, configured } = this.state()
    if (configured && !this.locked && idleMinutes > 0 && seconds >= idleMinutes * 60) this.lock()
  }

  screenLocked() {
    if (this.stored && !this.locked && this.state().onScreenLock) this.lock()
  }
}
