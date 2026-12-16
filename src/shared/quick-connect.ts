/**
 * Quick Connect: open a one-off SSH session without saving a connection.
 *
 * The session still runs on an ordinary `Profile` — every consumer downstream
 * (tab title, session log header, audit row, `{{SESSION_HOST}}`) reads
 * `session.profile` — but its id is `quick:<uuid>`, which no row in the
 * database has. That prefix is how the main process knows the password came
 * with the request and must never be looked up in, or written to, the keychain.
 */
import { z } from 'zod'

export const QUICK_ID_PREFIX = 'quick:'

/** True for the synthetic id a Quick Connect session runs under. */
export function isQuickProfileId(id: string | undefined | null): boolean {
  return typeof id === 'string' && id.startsWith(QUICK_ID_PREFIX)
}

/** What `sessions:open-quick` accepts. SSH only; no serial or local shells. */
export const QuickConnectSchema = z
  .object({
    host: z.string().trim().min(1, 'Host is required'),
    port: z.number().int().min(1).max(65535).default(22),
    username: z.string().trim().min(1, 'Username is required'),
    authMethod: z.enum(['password', 'key', 'agent']).default('password'),
    /** Managed key id (Key Manager). Wins over `keyPath`, as on saved hosts. */
    keyId: z.string().optional(),
    /** Private key file on disk. */
    keyPath: z.string().optional(),
    /**
     * Password (password auth) or key passphrase (key-file auth). Held in
     * memory for the connect only; never stored. `{{NAME}}` and
     * `{{secret:NAME}}` resolve exactly as they do for a saved password.
     */
    secret: z.string().optional(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (spec.authMethod === 'key' && !spec.keyId && !spec.keyPath?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['keyId'],
        message: 'Pick a managed key or a key file',
      })
    }
  })

export type QuickConnectSpec = z.input<typeof QuickConnectSchema>

export interface QuickTarget {
  host: string
  port?: number
  username?: string
}

/**
 * Parses the one-line form `user@host:port`. User and port are optional;
 * IPv6 goes in brackets (`root@[fe80::1]:2222`), and a bare IPv6 address
 * with no brackets is taken whole as the host. Returns null for anything
 * that is not a plausible target, so the dialog can leave the fields alone.
 */
export function parseQuickTarget(input: string): QuickTarget | null {
  const text = input.trim()
  if (!text || /\s/.test(text)) return null

  let username: string | undefined
  let rest = text
  const at = text.lastIndexOf('@')
  if (at !== -1) {
    username = text.slice(0, at)
    rest = text.slice(at + 1)
    if (!username) return null
  }
  if (!rest) return null

  let host: string
  let portText: string | undefined

  if (rest.startsWith('[')) {
    const close = rest.indexOf(']')
    if (close === -1) return null
    host = rest.slice(1, close)
    const after = rest.slice(close + 1)
    if (after) {
      if (!after.startsWith(':')) return null
      portText = after.slice(1)
    }
  } else {
    const colons = rest.split(':').length - 1
    if (colons === 1) {
      const idx = rest.indexOf(':')
      host = rest.slice(0, idx)
      portText = rest.slice(idx + 1)
    } else {
      // Zero colons: a plain host. Two or more: an unbracketed IPv6 address.
      host = rest
    }
  }

  if (!host || !/^[A-Za-z0-9._:%-]+$/.test(host)) return null

  let port: number | undefined
  if (portText !== undefined) {
    if (!/^\d{1,5}$/.test(portText)) return null
    port = Number(portText)
    if (port < 1 || port > 65535) return null
  }

  const target: QuickTarget = { host }
  if (port !== undefined) target.port = port
  if (username !== undefined) target.username = username
  return target
}

/** `user@host:port` for display and the recent list; brackets IPv6. */
export function formatQuickTarget(target: { host: string; port?: number; username?: string }): string {
  const host = target.host.includes(':') ? `[${target.host}]` : target.host
  const user = target.username ? `${target.username}@` : ''
  const port = target.port && target.port !== 22 ? `:${target.port}` : ''
  return `${user}${host}${port}`
}

/** How many recent quick targets are remembered (no passwords, ever). */
export const QUICK_RECENT_LIMIT = 10

/** Puts `entry` first, drops duplicates and trims to the limit. */
export function rememberQuickTarget(recent: string[], entry: string): string[] {
  return [entry, ...recent.filter((item) => item !== entry)].slice(0, QUICK_RECENT_LIMIT)
}
