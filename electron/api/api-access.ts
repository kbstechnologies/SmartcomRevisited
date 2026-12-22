import type { AccessToken, ApiState } from '../../src/shared/access'
import { TaskSchema } from '../../src/shared/automation'
import type { IpcRequest } from '../../src/shared/ipc'
import type { Operations } from '../operations'
import { controlService, listServices, readLog } from '../service-manager'
import type { ConnectionPool } from '../connection-pool'
import type { ConnectionGroup, Profile } from '../../src/shared/types'
import { ApiServer } from './api-server'
import { ApiError, type ApiHost } from './api-tools'
import { TokenStore } from './tokens'

export interface ApiAccessDeps {
  operations: Operations
  pool: ConnectionPool
  version: string
  settings: { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void }
  listProfiles: () => Profile[]
  listGroups: () => ConnectionGroup[]
  sessions: () => Array<{ profileId: string; status: string }>
  saveProfile: (profile: Profile) => Profile
  saveGroup: (group: ConnectionGroup) => ConnectionGroup
  onConnectionsChanged: () => void
  /** Asks the person here. `signal` withdraws the question. */
  ask: (
    question: { message: string; detail: string; action: string },
    signal: AbortSignal
  ) => Promise<boolean>
  isLocked: () => boolean
  audit: (entry: {
    profileId?: string
    source?: string
    action: string
    commands: string[]
    error?: string
  }) => void
}

const DEFAULT_PORT = 7420
const APPROVAL_MS = 3 * 60_000
/** Questions waiting at once. More are refused: nobody reads the tenth. */
const MAX_WAITING = 3

/** The API as the app sees it: tokens, on and off, and asking for agreement. */
export class ApiAccess {
  private readonly tokens: TokenStore
  private readonly server: ApiServer
  private error?: string
  private waiting = 0
  private turn: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: ApiAccessDeps) {
    this.tokens = new TokenStore(
      () => deps.settings.get('apiTokens'),
      (tokens) => deps.settings.set('apiTokens', tokens)
    )
    this.server = new ApiServer({
      host: this.host(),
      tokens: this.tokens,
      version: deps.version,
      audit: ({ by, tool, input, error }) =>
        deps.audit({ source: `api:${by}`, action: `API ${tool}`, commands: [input], error }),
    })
  }

  private config = () => {
    const saved = this.deps.settings.get<{ enabled: boolean; port: number }>('api')
    return { enabled: saved?.enabled ?? false, port: saved?.port ?? DEFAULT_PORT }
  }

  async start() {
    const { enabled, port } = this.config()
    this.server.stop()
    this.error = undefined
    if (!enabled) return
    await this.server.start(port).catch((error: unknown) => {
      this.error = error instanceof Error ? error.message : String(error)
    })
  }

  stop = () => this.server.stop()

  state(): ApiState {
    return {
      ...this.config(),
      running: this.server.port !== null,
      error: this.error,
      tokens: this.tokens.list(),
    }
  }

  private async approve(token: AccessToken, what: string, detail: string): Promise<void> {
    if (this.deps.isLocked()) throw new ApiError(423, 'SmartCOM is locked, so nobody can agree to this')
    if (this.waiting >= MAX_WAITING) throw new ApiError(429, 'Other requests are still waiting for an answer')
    this.waiting++
    try {
      const mine = this.turn.then(async () => {
        const timeout = new AbortController()
        const timer = setTimeout(() => timeout.abort(), APPROVAL_MS)
        try {
          return await this.deps.ask(
            {
              message: `${what}?`,
              detail: `Asked for by "${token.name}" through the API.\n\n${detail}`,
              action: 'Allow once',
            },
            timeout.signal
          )
        } finally {
          clearTimeout(timer)
        }
      })
      this.turn = mine.catch(() => undefined)
      if (!(await mine)) throw new ApiError(403, 'The person at the computer did not agree')
    } finally {
      this.waiting--
    }
  }

  private host(): ApiHost {
    const { operations, pool } = this.deps
    const { monitor, automation } = operations
    const quiet = { interactive: false }
    return {
      servers: (token) =>
        token.scope.kind === 'all'
          ? this.deps.listProfiles().filter((profile) => profile.transport === 'ssh')
          : operations.resolve({ ...token.scope, tags: [] }),
      groups: this.deps.listGroups,
      status: (id) => monitor.status(id),
      check: (id) => monitor.check(id),
      history: (id, hours) => monitor.history(id, hours),
      alerts: () => monitor.alerts(),
      sessions: this.deps.sessions,
      services: (id) => pool.use(id, quiet, listServices),
      control: async (id, unit, action) => {
        const result = await pool.use(id, quiet, (client) => controlService(client, unit, action))
        this.deps.audit({
          profileId: id,
          source: 'api',
          action: `Service ${action}`,
          commands: [`${action} ${unit}`],
          error: result.ok ? undefined : result.output || 'Failed',
        })
        return result
      },
      log: (id, unit, lines) =>
        pool.use(id, quiet, (client) =>
          readLog(client, unit ? { kind: 'service', unit } : { kind: 'system' }, lines)
        ),
      tasks: () => automation.list(),
      task: (id) => automation.get(id),
      runs: () => automation.runs(),
      run: (id) => automation.getRun(id),
      runTask: async (id, { dryRun, variables, by, only }) => {
        const started = await automation.run(id, {
          trigger: 'api',
          dryRun,
          variables,
          requestedBy: by,
          only: automation.get(id)?.action.kind === 'sync' ? undefined : only,
        })
        return started.id
      },
      runCommand: async (profileIds, command, { by, timeoutSeconds, approved }) => {
        const task = TaskSchema.parse({
          name: command.split('\n')[0].slice(0, 80),
          action: { kind: 'commands', steps: [{ command, timeoutSeconds }] },
          targets: { profileIds },
          allowProduction: approved,
          notify: 'never',
        })
        return (await automation.runTask(task, { trigger: 'api', requestedBy: by })).id
      },
      saveConnection: (profile) => {
        const saved = this.deps.saveProfile(profile)
        this.deps.onConnectionsChanged()
        return saved
      },
      saveGroup: (group) => {
        const saved = this.deps.saveGroup(group)
        this.deps.onConnectionsChanged()
        return saved
      },
      approve: (token, what, detail) => this.approve(token, what, detail),
    }
  }

  async handle(request: IpcRequest): Promise<{ success: true; data?: unknown } | null> {
    switch (request.channel) {
      case 'api:state':
        return { success: true, data: this.state() }
      case 'api:configure':
        this.deps.settings.set('api', request.data)
        this.deps.audit({
          source: 'api',
          action: `API turned ${request.data.enabled ? 'on' : 'off'}`,
          commands: [],
        })
        await this.start()
        return { success: true, data: this.state() }
      case 'api:create-token': {
        const { token, secret } = this.tokens.create(request.data)
        this.deps.audit({
          source: 'api',
          action: 'Create API token',
          commands: [`${token.name}: ${token.permissions.join(', ')}`],
        })
        return { success: true, data: { secret, state: this.state() } }
      }
      case 'api:update-token': {
        const { id, token } = request.data
        this.tokens.update(id, token)
        this.deps.audit({
          source: 'api',
          action: 'Change API token',
          commands: [`${token.name}: ${token.permissions.join(', ')}`],
        })
        return { success: true, data: this.state() }
      }
      case 'api:delete-token': {
        const name = this.tokens.list().find((token) => token.id === request.data.id)?.name
        this.tokens.delete(request.data.id)
        this.deps.audit({ source: 'api', action: 'Delete API token', commands: [name ?? ''] })
        return { success: true, data: this.state() }
      }
      default:
        return null
    }
  }
}
