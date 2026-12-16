import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { isValidSecretName } from '../src/shared/secret-refs'

/**
 * The password manager's store: named entries a connection or a button can use
 * by reference (`{{secret:NAME}}`).
 *
 * Two halves, kept apart on purpose:
 *
 *  - **Values** go to the OS keystore through the same `keytar` surface every
 *    other secret in the app uses (DPAPI on Windows), under the account
 *    `pw:<NAME>`. Nothing here ever writes a value in plain text.
 *  - **Metadata** (name, username, note, when it changed) is a small JSON file
 *    beside the credentials, so the list can be shown without decrypting
 *    anything.
 *
 * The renderer only ever sees metadata. A value leaves this class for two
 * callers alone: the SSH client at connect time and the macro engine at the
 * moment it writes a step to the shell.
 */

export interface PasswordEntry {
  name: string
  username?: string
  note?: string
  updatedAt: string
}

export interface SecretBackend {
  getPassword(service: string, account: string): Promise<string | null>
  setPassword(service: string, account: string, password: string): Promise<void>
  deletePassword(service: string, account: string): Promise<boolean>
}

export const PASSWORD_ACCOUNT_PREFIX = 'pw:'

export const passwordAccount = (name: string): string => `${PASSWORD_ACCOUNT_PREFIX}${name}`

export class PasswordStore {
  private entries = new Map<string, PasswordEntry>()

  constructor(
    private readonly metadataPath: string,
    private readonly backend: SecretBackend,
    private readonly service: string
  ) {
    this.load()
  }

  private load(): void {
    try {
      if (!existsSync(this.metadataPath)) return
      const parsed: PasswordEntry[] = JSON.parse(readFileSync(this.metadataPath, 'utf8'))
      for (const entry of parsed) {
        if (entry?.name && isValidSecretName(entry.name)) this.entries.set(entry.name, entry)
      }
    } catch {
      // A corrupt list loses labels, not secrets: the values are still in the
      // keystore and come back the next time the entry is saved under its name.
      this.entries.clear()
    }
  }

  private persist(): void {
    const payload = JSON.stringify(this.list(), null, 2)
    const temp = `${this.metadataPath}.tmp`
    writeFileSync(temp, payload, { mode: 0o600 })
    renameSync(temp, this.metadataPath)
  }

  /** Metadata only, sorted by name. Never values. */
  list(): PasswordEntry[] {
    return [...this.entries.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  has(name: string): boolean {
    return this.entries.has(name)
  }

  /**
   * Adds or updates an entry. `password` undefined keeps the stored value, so
   * renaming a note or a username never needs the secret retyped. A new entry
   * must have one.
   */
  async save(input: {
    name: string
    username?: string
    note?: string
    password?: string
  }): Promise<PasswordEntry> {
    const name = input.name.trim()
    if (!isValidSecretName(name)) {
      throw new Error(
        'Names use letters, digits, _ . and -, start with a letter or _, and are at most 64 characters.'
      )
    }
    const existing = this.entries.get(name)
    if (!existing && (input.password === undefined || input.password === '')) {
      throw new Error('A new entry needs a password.')
    }

    if (input.password !== undefined && input.password !== '') {
      await this.backend.setPassword(this.service, passwordAccount(name), input.password)
    }

    const entry: PasswordEntry = {
      name,
      username: input.username?.trim() || undefined,
      note: input.note?.trim() || undefined,
      updatedAt: new Date().toISOString(),
    }
    this.entries.set(name, entry)
    this.persist()
    return entry
  }

  /**
   * Writes an entry exactly as it came from the cloud vault, keeping its
   * `updatedAt` so the next sync does not see it as a fresh local change.
   */
  async importEntry(entry: PasswordEntry, password: string): Promise<PasswordEntry> {
    if (!isValidSecretName(entry.name)) throw new Error(`Invalid entry name from sync: ${entry.name}`)
    await this.backend.setPassword(this.service, passwordAccount(entry.name), password)
    const stored: PasswordEntry = {
      name: entry.name,
      username: entry.username || undefined,
      note: entry.note || undefined,
      updatedAt: entry.updatedAt,
    }
    this.entries.set(entry.name, stored)
    this.persist()
    return stored
  }

  get(name: string): PasswordEntry | undefined {
    return this.entries.get(name)
  }

  async remove(name: string): Promise<boolean> {
    const had = this.entries.delete(name)
    await this.backend.deletePassword(this.service, passwordAccount(name))
    if (had) this.persist()
    return had
  }

  /**
   * Values for the named entries that exist. Missing names are simply absent;
   * `resolveSecretRefs` turns that into an error naming them.
   */
  async values(names: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const name of names) {
      if (!this.entries.has(name)) continue
      const value = await this.backend.getPassword(this.service, passwordAccount(name))
      if (value !== null) out[name] = value
    }
    return out
  }
}
