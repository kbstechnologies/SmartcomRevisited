import { randomUUID } from 'crypto'
import type { Client, ClientChannel } from 'ssh2'
import type {
  LogFollowEvent,
  LogSource,
  ServiceAction,
  ServiceInfo,
  ServiceResult,
} from '../src/shared/services'
import { UnitSchema } from '../src/shared/services'
import { execOn, shellQuote } from './remote-exec'

/** Services on a server, through its own service manager and with the account's own rights. */

const LIST_SCRIPT = `export LC_ALL=C PATH="$PATH:/usr/sbin:/sbin"
if command -v systemctl >/dev/null && [ -d /run/systemd/system ]; then
  echo '@@systemd'; systemctl list-units --type=service --all --no-legend --plain --no-pager
  echo '@@files'; systemctl list-unit-files --type=service --no-legend --no-pager
elif command -v rc-status >/dev/null; then
  echo '@@openrc'; rc-status -a -C
elif command -v service >/dev/null; then
  echo '@@sysv'; service --status-all 2>&1
else exit 3; fi`

const STATES: Record<string, ServiceInfo['state']> = {
  active: 'running',
  reloading: 'changing',
  activating: 'changing',
  deactivating: 'changing',
  inactive: 'stopped',
  failed: 'failed',
}

export function parseServices(output: string): ServiceInfo[] {
  const lines = output.split(/\r?\n/)
  const services = new Map<string, ServiceInfo>()
  let part = ''
  for (const line of lines) {
    if (line.startsWith('@@')) {
      part = line.slice(2)
      continue
    }
    if (part === 'systemd') {
      const match = /^\W*(\S+)\.service\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line)
      if (!match) continue
      const [, name, loaded, active, sub, description] = match
      // Named by another unit but not installed.
      if (loaded === 'not-found') continue
      services.set(name, { name, description, state: STATES[active] ?? 'unknown', detail: sub })
    } else if (part === 'files') {
      const match = /^(\S+)\.service\s+(\S+)/.exec(line)
      if (!match || match[1].endsWith('@')) continue
      const known = services.get(match[1])
      if (known) known.startup = match[2]
      else if (match[2] !== 'masked' && match[2] !== 'alias') {
        services.set(match[1], {
          name: match[1],
          description: '',
          state: 'stopped',
          detail: 'not loaded',
          startup: match[2],
        })
      }
    } else if (part === 'openrc') {
      const match = /^\s+(\S+)\s+\[\s*(\w+).*\]/.exec(line)
      if (!match) continue
      const state = { started: 'running', stopped: 'stopped', crashed: 'failed' }[match[2]]
      services.set(match[1], {
        name: match[1],
        description: '',
        state: (state as ServiceInfo['state']) ?? 'unknown',
        detail: match[2],
      })
    } else if (part === 'sysv') {
      const match = /^\s*\[\s*([+\-?])\s*\]\s+(\S+)/.exec(line)
      if (!match) continue
      const state = { '+': 'running', '-': 'stopped', '?': 'unknown' }[match[1]]
      services.set(match[2], {
        name: match[2],
        description: '',
        state: state as ServiceInfo['state'],
        detail: state as string,
      })
    }
  }
  const order = { failed: 0, changing: 1, running: 2, unknown: 3, stopped: 4 }
  return [...services.values()].sort(
    (a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name)
  )
}

export async function listServices(client: Client): Promise<ServiceInfo[]> {
  const result = await execOn(client, LIST_SCRIPT, { timeoutMs: 20_000 })
  const services = parseServices(result.stdout)
  if (services.length === 0) {
    throw new Error('This server has no service manager that SmartCOM knows')
  }
  return services
}

/** As root directly, through sudo where it asks nothing, or with the password given. */
async function privileged(
  client: Client,
  command: string,
  password: string | undefined,
  timeoutMs: number
): Promise<ServiceResult> {
  const can = await execOn(
    client,
    `if [ "$(id -u)" = 0 ]; then echo root; elif ! command -v sudo >/dev/null; then echo plain; elif sudo -n true 2>/dev/null; then echo sudo; else echo password; fi`
  )
  const way = can.stdout.trim()
  if (way === 'password' && password === undefined) {
    return { ok: false, needsPassword: true, output: 'sudo needs your password on this server' }
  }
  const result = await execOn(
    client,
    way === 'sudo'
      ? `sudo -n ${command}`
      : way === 'password'
        ? `sudo -k -S -p '' ${command}`
        : command,
    { timeoutMs, stdin: way === 'password' ? `${password}\n` : undefined }
  )
  const output = `${result.stdout}${result.stderr}`.trim()
  if (result.timedOut) return { ok: false, output: 'It is taking too long. Check its status.' }
  if (way === 'password' && result.code !== 0 && /try again|incorrect|no password/i.test(output)) {
    return { ok: false, needsPassword: true, output: 'sudo did not accept that password' }
  }
  return { ok: result.code === 0, output }
}

export async function controlService(
  client: Client,
  unit: string,
  action: ServiceAction,
  password?: string
): Promise<ServiceResult> {
  const name = shellQuote(UnitSchema.parse(unit))
  const systemd = (await execOn(client, '[ -d /run/systemd/system ]')).code === 0
  return privileged(
    client,
    systemd ? `systemctl ${action} -- ${name}` : `service ${name} ${action}`,
    password,
    120_000
  )
}

/** The status page and configuration a service runs with. */
export async function describeService(
  client: Client,
  unit: string
): Promise<{ status: string; config: string; configPath?: string }> {
  const name = shellQuote(UnitSchema.parse(unit))
  const [status, config, path] = await Promise.all([
    execOn(
      client,
      `systemctl status --no-pager -l -n 20 -- ${name} 2>&1 || service ${name} status 2>&1`
    ),
    execOn(client, `systemctl cat --no-pager -- ${name} 2>/dev/null || cat /etc/init.d/${name}`),
    execOn(client, `systemctl show -p FragmentPath --value -- ${name} 2>/dev/null`),
  ])
  return {
    status: status.stdout.trim(),
    config: config.stdout.trim(),
    configPath: path.stdout.trim() || undefined,
  }
}

const READ_ALL = 'S=; if [ "$(id -u)" != 0 ] && sudo -n true 2>/dev/null; then S="sudo -n"; fi;'

const logCommand = (source: LogSource, lines: number, follow: boolean): string => {
  if (source.kind === 'file') {
    return `$S tail -n ${lines} ${follow ? '-F' : ''} -- ${shellQuote(source.path)}`
  }
  const unit = source.kind === 'service' ? `-u ${shellQuote(UnitSchema.parse(source.unit))}` : ''
  return `$S journalctl --no-pager -o short-iso -n ${lines} ${follow ? '-f' : ''} ${unit}`
}

export async function readLog(client: Client, source: LogSource, lines: number): Promise<string> {
  const result = await execOn(client, `${READ_ALL} ${logCommand(source, lines, false)}`, {
    maxBytes: 2 * 1024 * 1024,
  })
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || 'This server keeps no log that can be read this way')
  }
  return result.stdout
}

/** Logs watched live. Each holds a connection open until it is stopped. */
export class LogFollower {
  private readonly streams = new Map<string, () => void>()

  constructor(
    private readonly withClient: <T>(
      profileId: string,
      work: (client: Client) => Promise<T>
    ) => Promise<T>,
    private readonly emit: (event: LogFollowEvent) => void
  ) {}

  start(profileId: string, source: LogSource): string {
    const id = randomUUID()
    let stop = () => undefined as void
    let stopped = false
    this.streams.set(id, () => {
      stopped = true
      stop()
    })

    this.withClient(profileId, async (client) => {
      if (stopped) return
      const stream = await new Promise<ClientChannel>((resolve, reject) =>
        client.exec(
          // The reader is ended when our side closes: without this, a quiet
          // log would leave a process on the server until its next line.
          `${READ_ALL} { ${logCommand(source, 200, true)}; } </dev/null & p=$!; cat >/dev/null; kill $p $(ps -o pid= --ppid $p 2>/dev/null) 2>/dev/null`,
          (error, channel) => (error ? reject(error) : resolve(channel))
        )
      )
      stop = () => {
        stream.end()
        // Give the server a moment to clean up before the channel goes.
        setTimeout(() => stream.close(), 500)
      }
      if (stopped) stop()
      await new Promise<void>((resolve) => {
        let pending = ''
        let timer: NodeJS.Timeout | null = null
        const flush = () => {
          timer = null
          if (pending && !stopped) this.emit({ id, text: pending })
          pending = ''
        }
        const add = (chunk: Buffer) => {
          pending += chunk.toString('utf8')
          timer ??= setTimeout(flush, 100)
        }
        stream.on('data', add)
        stream.stderr.on('data', add)
        const over = () => {
          flush()
          resolve()
        }
        stream.on('close', over)
        stream.on('error', over)
        client.once('close', over)
      })
    })
      .then(
        () => this.emit({ id, ended: true }),
        (error: unknown) =>
          this.emit({ id, ended: true, error: error instanceof Error ? error.message : String(error) })
      )
      .finally(() => this.streams.delete(id))
    return id
  }

  stop(id: string) {
    this.streams.get(id)?.()
  }

  stopAll() {
    for (const stop of this.streams.values()) stop()
  }
}
