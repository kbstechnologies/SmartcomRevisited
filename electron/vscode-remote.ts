import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import type { Duplex } from 'stream'
import type { Profile } from '../src/shared/types'
import type { KnownHostKey } from './host-keys'
import { listenLocally } from './tunnels'

/**
 * Opens a server in VS Code with its Remote-SSH extension.
 *
 * VS Code uses OpenSSH, which knows nothing of SmartCOM's routes. So a server
 * behind a jump host or Session Manager gets a port on this computer that
 * SmartCOM carries along the route; the SSH session inside it is VS Code's own,
 * end to end, and signs in and checks the host key itself.
 */

const CONFIG = 'smartcom_config'
const KNOWN = 'smartcom_known_hosts'
const INCLUDE = `Include ${CONFIG}`

export interface VsCodeRemoteDeps {
  sshDir?: string
  hostKeys: () => KnownHostKey[]
  /** A stream to the server's SSH port along its route, and who is there. */
  openRoute: (profile: Profile) => Promise<{ sock?: Duplex; hostId: string; close: () => void }>
  launch: (args: string[]) => Promise<void>
  confirm: (question: { message: string; detail: string; action: string }) => Promise<boolean>
}

/** Anything unusual could start another directive or break out of its line. */
const plain = (value: string, what: string): string => {
  if (/[\s"'\\#%$`]|[^\x21-\x7e]/.test(value)) {
    throw new Error(`VS Code cannot be given this ${what}: ${value}`)
  }
  return value
}

export function hostEntry(options: {
  alias: string
  host: string
  port: number
  user: string
  identityFile?: string
  /** Keys are on file for it: then nothing else is accepted. */
  known: boolean
}): string {
  const lines = [
    `Host ${options.alias}`,
    `  HostName ${plain(options.host, 'address')}`,
    `  Port ${options.port}`,
    `  User ${plain(options.user, 'user name')}`,
  ]
  if (options.identityFile) {
    if (/["\r\n]/.test(options.identityFile)) throw new Error('That key file name cannot be used')
    lines.push(
      `  IdentityFile "${options.identityFile.replace(/\\/g, '/').replace(/%/g, '%%')}"`
    )
  }
  if (options.known) {
    lines.push(
      `  HostKeyAlias ${options.alias}`,
      `  UserKnownHostsFile ~/.ssh/${KNOWN}`,
      '  StrictHostKeyChecking yes'
    )
  }
  return `${lines.join('\n')}\n`
}

const replaceFile = (path: string, text: string) => {
  writeFileSync(`${path}.tmp`, text, { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
}

export class VsCodeRemote {
  /** Ports carrying a route, by connection id. */
  private readonly ports = new Map<string, { port: number; close: () => void }>()

  constructor(private readonly deps: VsCodeRemoteDeps) {}

  private get sshDir() {
    return this.deps.sshDir ?? join(homedir(), '.ssh')
  }

  static extensionInstalled(extensions = join(homedir(), '.vscode', 'extensions')): boolean {
    return (
      existsSync(extensions) &&
      readdirSync(extensions).some((name) => name.startsWith('ms-vscode-remote.remote-ssh-'))
    )
  }

  private async allowInclude() {
    const path = join(this.sshDir, 'config')
    const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
    if (text.split(/\r?\n/).some((line) => line.trim() === INCLUDE)) return
    const agreed = await this.deps.confirm({
      message: 'Let VS Code find SmartCOM servers?',
      detail:
        `VS Code reads servers from ${path}. SmartCOM will add one line at the top:\n\n${INCLUDE}\n\n` +
        'Servers you open are then listed in that separate file. No password is written.',
      action: 'Add the line',
    })
    if (!agreed) throw new Error('Cancelled')
    mkdirSync(this.sshDir, { recursive: true, mode: 0o700 })
    // First, because OpenSSH keeps the first value it finds for each setting.
    const eol = text.includes('\r\n') ? '\r\n' : '\n'
    replaceFile(path, `${INCLUDE}${eol}${text ? eol + text : ''}`)
  }

  async open(profile: Profile, folder: string | undefined): Promise<{ alias: string }> {
    if (profile.transport !== 'ssh') throw new Error('VS Code needs an SSH connection')
    const alias = `smartcom-${profile.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'server'}-${profile.id!.slice(0, 6)}`
    const direct = (profile.route?.kind ?? 'direct') === 'direct'

    // Opening the route also says who is at its end, for the host key.
    const route = await this.deps.openRoute(profile)
    route.close()
    const keys = this.deps.hostKeys().filter((key) => key.hostId === route.hostId)
    if (!direct && keys.length === 0) {
      throw new Error(`Connect to "${profile.name}" here once first, to confirm its host key`)
    }
    await this.allowInclude()

    let [host, port] = [profile.host, profile.port]
    if (!direct) {
      host = '127.0.0.1'
      port = await this.carry(profile)
    }
    this.write(alias, {
      entry: hostEntry({
        alias,
        host,
        port,
        user: profile.username,
        identityFile: profile.authMethod === 'key' ? profile.keyPath : undefined,
        known: keys.length > 0,
      }),
      keys: keys.map((key) => `${alias} ${key.type} ${key.key}`),
    })
    await this.deps.launch(['--remote', `ssh-remote+${alias}`, ...(folder ? [folder] : [])])
    return { alias }
  }

  private async carry(profile: Profile): Promise<number> {
    const existing = this.ports.get(profile.id!)
    if (existing) return existing.port
    const listener = await listenLocally(0, async () => {
      const { sock, close } = await this.deps.openRoute(profile)
      if (!sock) throw new Error('That server is no longer behind a route')
      sock.once('close', close)
      return sock
    })
    this.ports.set(profile.id!, listener)
    return listener.port
  }

  /** Replaces this server's part of both files and leaves the others. */
  private write(alias: string, { entry, keys }: { entry: string; keys: string[] }) {
    const read = (name: string) => {
      const path = join(this.sshDir, name)
      return existsSync(path) ? readFileSync(path, 'utf8') : ''
    }
    const others = read(CONFIG)
      .split(/^(?=Host )/m)
      .filter((part) => part.startsWith('Host ') && !part.startsWith(`Host ${alias}\n`))
    replaceFile(
      join(this.sshDir, CONFIG),
      `# Written by SmartCOM. Changes here are replaced.\n\n${[...others, entry].join('')}`
    )
    const known = read(KNOWN)
      .split('\n')
      .filter((line) => line && !line.startsWith(`${alias} `))
    replaceFile(join(this.sshDir, KNOWN), `${[...known, ...keys].join('\n')}\n`)
  }

  closeAll() {
    for (const { close } of this.ports.values()) close()
    this.ports.clear()
  }
}
