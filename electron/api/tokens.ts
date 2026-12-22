import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto'
import type { AccessToken, TokenInput } from '../../src/shared/access'

interface StoredToken extends AccessToken {
  /** Of the secret, which itself is shown once and never kept. */
  hash: string
}

const PREFIX = 'sc_'
const digest = (secret: string) => createHash('sha256').update(secret).digest()

/** Access tokens. 256 random bits each, so a plain hash is enough to store. */
export class TokenStore {
  constructor(
    private readonly read: () => StoredToken[] | null,
    private readonly write: (tokens: StoredToken[]) => void
  ) {}

  private all = () => this.read() ?? []

  list(): AccessToken[] {
    return this.all().map(({ hash: _hash, ...token }) => token)
  }

  create(input: TokenInput): { token: AccessToken; secret: string } {
    const secret = PREFIX + randomBytes(32).toString('base64url')
    const token: AccessToken = {
      ...input,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    }
    this.write([...this.all(), { ...token, hash: digest(secret).toString('hex') }])
    return { token, secret }
  }

  update(id: string, input: TokenInput) {
    this.write(this.all().map((token) => (token.id === id ? { ...token, ...input } : token)))
  }

  delete(id: string) {
    this.write(this.all().filter((token) => token.id !== id))
  }

  /** The token a secret belongs to, or null. */
  find(secret: string): AccessToken | null {
    const given = digest(secret)
    let found: StoredToken | null = null
    // Every one is compared, so the time taken says nothing.
    for (const token of this.all()) {
      if (timingSafeEqual(given, Buffer.from(token.hash, 'hex'))) found = token
    }
    if (!found) return null
    if (found.expiresAt && Date.parse(found.expiresAt) <= Date.now()) return null
    const now = Date.now()
    if (!found.lastUsedAt || now - Date.parse(found.lastUsedAt) > 60_000) {
      const used = new Date(now).toISOString()
      this.write(this.all().map((t) => (t.id === found!.id ? { ...t, lastUsedAt: used } : t)))
    }
    const { hash: _hash, ...token } = found
    return token
  }
}
