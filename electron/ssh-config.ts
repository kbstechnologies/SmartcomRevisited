import { existsSync, readdirSync, readFileSync } from 'fs'
import { homedir, userInfo } from 'os'
import { basename, dirname, isAbsolute, join, resolve } from 'path'
import { ProfileSchema, type Profile, type Route } from '../src/shared/types'

/** Reads `~/.ssh/config`, following OpenSSH's rule that the first value wins. */

export interface SshConfigHost {
  alias: string
  host: string
  user?: string
  port: number
  identityFile?: string
  /** `ProxyJump` entries, nearest first. */
  jumps: string[]
  /** Set when the host goes through AWS Session Manager. */
  ssm?: { instanceId: string; awsProfile: string; region: string }
  /** Why it cannot be imported as it stands. */
  problem?: string
}

interface Block {
  patterns: string[]
  options: Map<string, string[]>
}

const MAX_INCLUDE_DEPTH = 8

const words = (value: string): string[] =>
  (value.match(/"[^"]*"|\S+/g) ?? []).map((word) => word.replace(/^"|"$/g, ''))

const wildcard = (pattern: string): RegExp =>
  new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')}$`,
    'i'
  )

const expandHome = (path: string): string =>
  path.replace(/^~(?=$|[\\/])/, homedir()).replace(/%d/g, homedir())

function included(pattern: string, sshDir: string): string[] {
  const expanded = expandHome(pattern)
  const full = isAbsolute(expanded) ? expanded : resolve(sshDir, expanded)
  if (!/[*?]/.test(basename(full))) return existsSync(full) ? [full] : []
  if (!existsSync(dirname(full))) return []
  const matcher = wildcard(basename(full))
  return readdirSync(dirname(full))
    .filter((name) => matcher.test(name))
    .sort()
    .map((name) => join(dirname(full), name))
}

/** Servers SmartCOM itself wrote down for VS Code: they are saved here already. */
const isOurs = (path: string) => basename(path) === 'smartcom_config'

function readBlocks(file: string, sshDir: string, depth = 0): Block[] {
  if (depth > MAX_INCLUDE_DEPTH || !existsSync(file)) return []
  let current: Block | null = { patterns: ['*'], options: new Map() }
  const blocks: Block[] = [current]

  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match = line.match(/^(\S+?)(?:\s*=\s*|\s+)(.*)$/)
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim()

    if (key === 'host') {
      current = { patterns: words(value), options: new Map() }
      blocks.push(current)
    } else if (key === 'match') {
      // Conditions can run commands. Its settings are left out, not guessed.
      current = null
    } else if (key === 'include' && current) {
      const outer: Block = current
      for (const pattern of words(value)) {
        for (const path of included(pattern, sshDir).filter((path) => !isOurs(path))) {
          for (const block of readBlocks(path, sshDir, depth + 1)) {
            // Lines before the first Host belong to the block that included them.
            blocks.push(
              block.patterns.length === 1 && block.patterns[0] === '*'
                ? { ...block, patterns: outer.patterns }
                : block
            )
          }
        }
      }
      current = { patterns: outer.patterns, options: new Map() }
      blocks.push(current)
    } else if (current) {
      current.options.set(key, [...(current.options.get(key) ?? []), value])
    }
  }
  return blocks
}

function parseSsm(command: string, alias: string, host: string): SshConfigHost['ssm'] | null {
  if (!/\bssm\s+start-session\b/.test(command)) return null
  const flag = (name: string) => command.match(new RegExp(`--${name}[ =]["']?([^\\s"']+)`))?.[1]
  const target = (flag('target') ?? '').replace(/%h/g, host).replace(/%n/g, alias)
  if (!/^m?i-[0-9a-f]{8,17}$/.test(target)) return null
  return {
    instanceId: target,
    awsProfile: flag('profile') ?? process.env.AWS_PROFILE ?? 'default',
    region: flag('region') ?? process.env.AWS_REGION ?? '',
  }
}

export function readSshConfig(file: string): SshConfigHost[] {
  const blocks = readBlocks(file, dirname(file))
  const aliases = [
    ...new Set(
      blocks.flatMap((block) => block.patterns.filter((pattern) => !/[*?!]/.test(pattern)))
    ),
  ]

  return aliases.map((alias) => {
    const matching = blocks.filter(
      ({ patterns }) =>
        patterns.some((p) => !p.startsWith('!') && wildcard(p).test(alias)) &&
        !patterns.some((p) => p.startsWith('!') && wildcard(p.slice(1)).test(alias))
    )
    const first = (key: string) => {
      const value = matching.find((block) => block.options.has(key))?.options.get(key)?.[0]
      return value === undefined ? undefined : words(value).join(' ')
    }

    const host = (first('hostname') ?? alias).replace(/%h/g, alias)
    const jump = first('proxyjump')
    const command = first('proxycommand')
    const identity = first('identityfile')
    const entry: SshConfigHost = {
      alias,
      host,
      user: first('user'),
      port: Number(first('port')) || 22,
      identityFile: identity && identity !== 'none' ? expandHome(identity) : undefined,
      jumps: jump && jump !== 'none' ? jump.split(',').map((hop) => hop.trim()) : [],
    }

    if (entry.jumps.length === 0 && command && command !== 'none') {
      const ssm = parseSsm(command, alias, host)
      if (!ssm) {
        // Importing it as a direct connection would skip whatever the command does.
        entry.problem = `Uses a ProxyCommand SmartCOM cannot run: ${command}`
      } else if (!ssm.region) {
        entry.problem = 'Goes through Session Manager without naming a region'
      } else {
        entry.ssm = ssm
      }
    }
    return entry
  })
}

/**
 * Connections for the chosen hosts. Jump hosts they need are added too, unless
 * a saved connection already has that name. `save` returns the stored row.
 */
export function importSshConfig(
  hosts: SshConfigHost[],
  chosen: string[],
  existing: Profile[],
  groupId: string | undefined,
  save: (profile: Profile) => Profile
): { imported: string[]; skipped: Array<{ alias: string; reason: string }> } {
  const byAlias = new Map(hosts.map((host) => [host.alias, host]))
  const saved = new Map(existing.map((profile) => [profile.name.toLowerCase(), profile]))
  const imported: string[] = []
  const skipped: Array<{ alias: string; reason: string }> = []

  const ensure = (name: string, trail: string[]): Profile => {
    const already = saved.get(name.toLowerCase())
    if (already) return already
    if (trail.includes(name)) throw new Error(`Its jump hosts lead back to ${name}`)

    let entry = byAlias.get(name)
    if (!entry) {
      // A jump written out as user@host:port rather than as a Host.
      const match = name.match(/^(?:ssh:\/\/)?(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/)
      if (!match) throw new Error(`Cannot read the jump host "${name}"`)
      const [, user, rawHost, port] = match
      const base = byAlias.get(rawHost)
      entry = {
        ...(base ?? { host: rawHost.replace(/^\[|\]$/g, ''), jumps: [] }),
        alias: name,
        user: user ?? base?.user,
        port: Number(port) || base?.port || 22,
      }
    }
    if (entry.problem) throw new Error(entry.problem)

    let route: Route | undefined
    if (entry.ssm) route = { kind: 'ssm', ...entry.ssm }
    if (entry.jumps.length > 0) {
      route = {
        kind: 'jump',
        hops: entry.jumps.map((hop) => ensure(hop, [...trail, name]).id!),
      }
    }

    const profile = save(
      ProfileSchema.parse({
        name,
        host: entry.host,
        port: entry.port,
        username: entry.user ?? userInfo().username,
        authMethod: entry.identityFile ? 'key' : 'agent',
        keyPath: entry.identityFile,
        groupId,
        route,
      })
    )
    saved.set(name.toLowerCase(), profile)
    imported.push(name)
    return profile
  }

  for (const alias of chosen) {
    if (saved.has(alias.toLowerCase())) {
      if (!imported.includes(alias)) skipped.push({ alias, reason: 'Already saved under this name' })
      continue
    }
    try {
      ensure(alias, [])
    } catch (error) {
      skipped.push({ alias, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  return { imported, skipped }
}
