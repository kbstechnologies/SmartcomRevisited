import { z } from 'zod'
import type { AccessToken, Permission } from '../../src/shared/access'
import { SERVICE_ACTIONS, UnitSchema, type ServiceAction } from '../../src/shared/services'
import type { SavedTask, TaskRun, TaskState } from '../../src/shared/automation'
import type { Alert, HealthSample, ServerStatus } from '../../src/shared/monitor'
import type { ServiceInfo, ServiceResult } from '../../src/shared/services'
import { ENVIRONMENTS, type ConnectionGroup, type Profile } from '../../src/shared/types'

/** What the API and the MCP server can do. Both are made from this one list. */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

export interface ApiHost {
  /** The servers a token may know about. */
  servers: (token: AccessToken) => Profile[]
  groups: () => ConnectionGroup[]
  status: (profileId: string) => ServerStatus
  check: (profileId: string) => Promise<HealthSample>
  history: (profileId: string, hours: number) => HealthSample[]
  alerts: () => Alert[]
  sessions: () => Array<{ profileId: string; status: string }>
  services: (profileId: string) => Promise<ServiceInfo[]>
  control: (profileId: string, unit: string, action: ServiceAction) => Promise<ServiceResult>
  log: (profileId: string, unit: string | undefined, lines: number) => Promise<string>
  tasks: () => TaskState[]
  task: (id: string) => SavedTask | null
  runs: () => TaskRun[]
  run: (id: string) => TaskRun | null
  runTask: (
    id: string,
    options: { dryRun: boolean; variables?: Record<string, string>; by: string; only: string[] }
  ) => Promise<string>
  /** `approved` says a person agreed to it on production. */
  runCommand: (
    profileIds: string[],
    command: string,
    options: { by: string; timeoutSeconds: number; approved: boolean }
  ) => Promise<string>
  saveConnection: (profile: Profile) => Profile
  saveGroup: (group: ConnectionGroup) => ConnectionGroup
  /** Asks the person at this computer. Throws unless they agree. */
  approve: (token: AccessToken, what: string, detail: string) => Promise<void>
}

interface Tool<T extends z.ZodRawShape = z.ZodRawShape> {
  name: string
  permission: Permission
  /** Path parameters start with a colon and are named as in `input`. */
  rest: `${'GET' | 'POST'} /v1/${string}`
  description: string
  input: z.ZodObject<T>
  changes?: boolean
  run: (args: z.infer<z.ZodObject<T>>, token: AccessToken, host: ApiHost) => unknown
}

const tool = <T extends z.ZodRawShape>(definition: Tool<T>): Tool =>
  definition as unknown as Tool

const server = z.string().min(1).describe('Name or id of the server')
/** Query strings carry text, MCP carries numbers. */
const count = (max: number, normal: number) =>
  z.coerce.number().int().min(1).max(max).default(normal)

/** Not there and not allowed look the same, so a token cannot map what it may not see. */
function find(host: ApiHost, token: AccessToken, name: string): Profile {
  const all = host.servers(token)
  const byId = all.find((profile) => profile.id === name)
  if (byId) return byId
  const named = all.filter((profile) => profile.name.toLowerCase() === name.toLowerCase())
  if (named.length > 1) {
    throw new ApiError(409, `${named.length} servers are called "${name}". Use the id.`)
  }
  if (named.length === 0) throw new ApiError(404, `There is no server "${name}"`)
  return named[0]
}

const isProduction = (profile: Profile) => profile.details.environment === 'production'

function summary(host: ApiHost, profile: Profile) {
  const status = host.status(profile.id!)
  const group = host.groups().find((item) => item.id === profile.groupId)
  const { fields, notes: _notes, ...details } = profile.details
  return {
    id: profile.id,
    name: profile.name,
    host: profile.host,
    port: profile.port,
    group: group?.name,
    tags: profile.tags ?? [],
    ...details,
    fields,
    reachedBy: profile.route?.kind ?? 'direct',
    os: status.facts?.os,
    health: status.config.mode === 'off' ? 'not watched' : status.stale ? 'stale' : status.sample?.state,
    checkedAt: status.sample?.at,
  }
}

/** What changes, old and new, so an address cannot be swapped unnoticed. */
function describeChange(before: Profile | null, next: Record<string, unknown>): string {
  const old = { ...before?.details, ...before } as Record<string, unknown>
  return Object.entries(next)
    .map(([key, value]) => {
      const was = before && key in old ? `  (was ${JSON.stringify(old[key])})` : ''
      return `${key}: ${JSON.stringify(value)}${was}`
    })
    .join('\n')
}

/** A run as one token may see it: other servers are left out. */
function visibleRun(host: ApiHost, token: AccessToken, run: TaskRun): TaskRun | null {
  const allowed = new Set(host.servers(token).map((profile) => profile.id))
  const servers = run.servers.filter((item) => allowed.has(item.profileId))
  if (servers.length === 0 && (run.servers.length > 0 || token.scope.kind !== 'all')) return null
  return { ...run, servers }
}

export const TOOLS: Tool[] = [
  tool({
    name: 'list_servers',
    permission: 'servers:read',
    rest: 'GET /v1/servers',
    description: 'Lists servers, or finds them by name, address, company, environment, role, tag or OS.',
    input: z.object({ query: z.string().optional() }),
    run: ({ query }, token, host) => {
      const words = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
      return host
        .servers(token)
        .map((profile) => summary(host, profile))
        .filter((item) => {
          const text = JSON.stringify(Object.values(item)).toLowerCase()
          return words.every((word) => text.includes(word))
        })
    },
  }),
  tool({
    name: 'get_server',
    permission: 'servers:read',
    rest: 'GET /v1/servers/:server',
    description: 'One server with its inventory: OS, processor, memory, disks, network, services.',
    input: z.object({ server }),
    run: (args, token, host) => {
      const profile = find(host, token, args.server)
      const status = host.status(profile.id!)
      return {
        ...summary(host, profile),
        notes: profile.details.notes,
        inventory: status.facts,
        lastConnectedAt: status.lastConnectedAt,
        lastHealthyAt: status.lastHealthyAt,
      }
    },
  }),
  tool({
    name: 'connection_status',
    permission: 'servers:read',
    rest: 'GET /v1/connections',
    description: 'Which servers have a terminal open in SmartCOM now.',
    input: z.object({}),
    run: (_args, token, host) => {
      const names = new Map(host.servers(token).map((profile) => [profile.id, profile.name]))
      return host
        .sessions()
        .filter((session) => names.has(session.profileId))
        .map(({ profileId, status }) => ({ id: profileId, server: names.get(profileId), status }))
    },
  }),
  tool({
    name: 'get_health',
    permission: 'health:read',
    rest: 'GET /v1/servers/:server/health',
    description: 'The latest health check of a server, with history when hours is given.',
    input: z.object({ server, hours: z.coerce.number().positive().max(24 * 90).optional() }),
    run: ({ server: name, hours }, token, host) => {
      const { id } = find(host, token, name)
      const { sample, stale, config } = host.status(id!)
      return {
        watched: config.mode,
        stale,
        latest: sample,
        history: hours ? host.history(id!, hours) : undefined,
      }
    },
  }),
  tool({
    name: 'check_health_now',
    permission: 'health:read',
    rest: 'POST /v1/servers/:server/health/check',
    description: 'Checks a server now and returns the result. Changes nothing on it.',
    input: z.object({ server }),
    run: (args, token, host) => host.check(find(host, token, args.server).id!),
  }),
  tool({
    name: 'list_alerts',
    permission: 'alerts:read',
    rest: 'GET /v1/alerts',
    description: 'Open alerts, and with include_resolved the recent ones that are over.',
    input: z.object({
      include_resolved: z
        .preprocess((value) => (value === 'true' ? true : value === 'false' ? false : value), z.boolean())
        .default(false),
    }),
    run: ({ include_resolved }, token, host) => {
      const allowed = new Set(host.servers(token).map((profile) => profile.id))
      return host
        .alerts()
        .filter((alert) => allowed.has(alert.profileId) && (include_resolved || !alert.resolvedAt))
    },
  }),
  tool({
    name: 'list_services',
    permission: 'services:read',
    rest: 'GET /v1/servers/:server/services',
    description: 'Services on a server with their state, failed ones first.',
    input: z.object({ server }),
    run: (args, token, host) => host.services(find(host, token, args.server).id!),
  }),
  tool({
    name: 'read_log',
    permission: 'logs:read',
    rest: 'GET /v1/servers/:server/log',
    description: 'The end of the log of one service, or of the whole system. Secrets are hidden.',
    input: z.object({ server, service: UnitSchema.optional(), lines: count(1000, 100) }),
    run: ({ server: name, service, lines }, token, host) =>
      host.log(find(host, token, name).id!, service, lines),
  }),
  tool({
    name: 'list_tasks',
    permission: 'automation:read',
    rest: 'GET /v1/tasks',
    description: 'Automation tasks and schedules, and whether this token may run each.',
    input: z.object({}),
    run: (_args, token, host) =>
      host.tasks().map(({ task, nextRunAt, lastRun, running }) => ({
        id: task.id,
        name: task.name,
        description: task.description,
        mayRun: token.permissions.includes('automation:run') && token.taskIds.includes(task.id),
        variables: task.variables.map(({ name, label, secret }) => ({ name, label, secret })),
        schedule: task.schedule,
        nextRunAt,
        lastRun,
        running,
      })),
  }),
  tool({
    name: 'list_runs',
    permission: 'automation:read',
    rest: 'GET /v1/runs',
    description: 'Recent runs of tasks and commands, newest first, without their output.',
    input: z.object({ limit: count(200, 50) }),
    run: ({ limit }, token, host) =>
      host
        .runs()
        .flatMap((run) => visibleRun(host, token, run) ?? [])
        .slice(0, limit)
        .map((run) => ({
          ...run,
          summary: undefined,
          servers: run.servers.map(({ name, status, error }) => ({ name, status, error })),
        })),
  }),
  tool({
    name: 'get_run',
    permission: 'automation:read',
    rest: 'GET /v1/runs/:run',
    description: 'One run with the output from each server.',
    input: z.object({ run: z.string().min(1) }),
    run: (args, token, host) => {
      const run = host.run(args.run)
      const visible = run && visibleRun(host, token, run)
      if (!visible) throw new ApiError(404, 'There is no such run')
      return visible
    },
  }),
  tool({
    name: 'run_task',
    permission: 'automation:run',
    rest: 'POST /v1/tasks/:task/run',
    description:
      'Starts one of the tasks this token may run, and returns the run id. With dry_run nothing is changed. Production servers are skipped unless the task itself allows them.',
    changes: true,
    input: z.object({
      task: z.string().min(1).describe('Name or id of the task'),
      dry_run: z.boolean().default(false),
      variables: z.record(z.string()).optional(),
    }),
    run: async ({ task: name, dry_run, variables }, token, host) => {
      const state = host.tasks().find(({ task }) => task.id === name || task.name === name)
      if (!state || !token.taskIds.includes(state.task.id)) {
        throw new ApiError(403, `This token may not run a task called "${name}"`)
      }
      // A sync has no list of servers to hold against the token's.
      if (state.task.action.kind === 'sync' && token.scope.kind !== 'all') {
        throw new ApiError(403, 'A token limited to some servers cannot run folder syncs')
      }
      const only = host.servers(token).map((profile) => profile.id!)
      const id = await host.runTask(state.task.id, {
        dryRun: dry_run,
        variables,
        by: token.name,
        only,
      })
      return { runId: id }
    },
  }),
  tool({
    name: 'list_approved_commands',
    permission: 'commands:run',
    rest: 'GET /v1/commands',
    description: 'Commands this token may run without a person agreeing each time.',
    input: z.object({}),
    run: (_args, token) => token.commands,
  }),
  tool({
    name: 'run_command',
    permission: 'commands:run',
    rest: 'POST /v1/commands/run',
    description:
      'Runs a shell command on servers and returns the run id. Unless it is an approved command on servers outside production, a person at the computer must agree first.',
    changes: true,
    input: z.object({
      servers: z.array(server).min(1).max(100),
      command: z.string().min(1).max(20_000),
      timeout_seconds: z.number().int().min(1).max(3600).default(120),
    }),
    run: async ({ servers, command, timeout_seconds }, token, host) => {
      const profiles = servers.map((name) => find(host, token, name))
      const free = token.commands.includes(command) && !profiles.some(isProduction)
      if (!free) {
        const where = profiles
          .map((profile) => `${profile.name}${isProduction(profile) ? '  (PRODUCTION)' : ''}`)
          .join('\n')
        await host.approve(token, 'Run a command', `${command}\n\nOn:\n${where}`)
      }
      const id = await host.runCommand(
        profiles.map((profile) => profile.id!),
        command,
        { by: token.name, timeoutSeconds: timeout_seconds, approved: !free }
      )
      return { runId: id }
    },
  }),
  tool({
    name: 'control_service',
    permission: 'services:control',
    rest: 'POST /v1/servers/:server/services/:service/:action',
    description: 'Starts, stops, restarts or reloads a service. A person must agree first.',
    changes: true,
    input: z.object({ server, service: UnitSchema, action: z.enum(SERVICE_ACTIONS) }),
    run: async ({ server: name, service, action }, token, host) => {
      const profile = find(host, token, name)
      await host.approve(
        token,
        `${action[0].toUpperCase()}${action.slice(1)} ${service}`,
        `On ${profile.name}${isProduction(profile) ? '  (PRODUCTION)' : ''}`
      )
      const result = await host.control(profile.id!, service, action)
      if (result.needsPassword) {
        throw new ApiError(409, 'sudo on that server asks for a password, which the API cannot give')
      }
      if (!result.ok) throw new ApiError(502, result.output || `Could not ${action} ${service}`)
      return { ok: true, output: result.output }
    },
  }),
  tool({
    name: 'save_connection',
    permission: 'connections:write',
    rest: 'POST /v1/connections',
    description:
      'Adds a connection, or with server changes one. A person must agree first. Passwords and keys cannot be set here.',
    changes: true,
    input: z.object({
      server: server.optional().describe('The connection to change. Leave out to add one'),
      name: z.string().min(1).max(200).optional(),
      host: z.string().min(1).max(255).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      username: z.string().min(1).max(200).optional(),
      group: z.string().optional().describe('Name of an existing group'),
      tags: z.array(z.string()).optional(),
      company: z.string().optional(),
      environment: z.enum(ENVIRONMENTS).optional(),
      role: z.string().optional(),
      location: z.string().optional(),
      notes: z.string().optional(),
    }),
    run: async ({ server: existing, group, company, environment, role, location, notes, ...basics }, token, host) => {
      const before = existing ? find(host, token, existing) : null
      if (!before && token.scope.kind !== 'all') {
        throw new ApiError(403, 'A token limited to some servers cannot add others')
      }
      if (!before && !(basics.name && basics.host && basics.username)) {
        throw new ApiError(400, 'A new connection needs name, host and username')
      }
      const found = group ? host.groups().find((item) => item.name === group) : undefined
      if (group && !found) throw new ApiError(404, `There is no group "${group}"`)
      if (found && token.scope.kind !== 'all' && !token.scope.groupIds.includes(found.id!)) {
        throw new ApiError(404, `There is no group "${group}"`)
      }
      const given = Object.fromEntries(
        Object.entries({ company, environment, role, location, notes }).filter(
          ([, value]) => value !== undefined
        )
      )
      const base = Object.fromEntries(
        Object.entries(basics).filter(([, value]) => value !== undefined)
      )
      const profile = {
        ...(before ?? { transport: 'ssh', authMethod: 'agent', port: 22 }),
        ...base,
        ...(found ? { groupId: found.id } : {}),
        details: { fields: {}, ...before?.details, ...given },
      } as Profile
      await host.approve(
        token,
        before ? `Change the connection ${before.name}` : `Add the connection ${basics.name}`,
        describeChange(before, { ...base, ...(group ? { group } : {}), ...given })
      )
      return summary(host, host.saveConnection(profile))
    },
  }),
  tool({
    name: 'create_group',
    permission: 'connections:write',
    rest: 'POST /v1/groups',
    description: 'Adds a group for connections. A person must agree first.',
    changes: true,
    input: z.object({ name: z.string().trim().min(1).max(200), parent: z.string().optional() }),
    run: async ({ name, parent }, token, host) => {
      const above = parent ? host.groups().find((item) => item.name === parent) : undefined
      if (parent && !above) throw new ApiError(404, `There is no group "${parent}"`)
      await host.approve(token, `Add the group ${name}`, parent ? `Inside ${parent}` : '')
      const saved = host.saveGroup({ name, parentId: above?.id, sortOrder: 0 } as ConnectionGroup)
      return { id: saved.id, name: saved.name }
    },
  }),
]

/** The part of JSON Schema that the inputs above need. */
export function jsonSchema(type: z.ZodTypeAny): Record<string, unknown> {
  const described = (schema: Record<string, unknown>) =>
    type.description ? { ...schema, description: type.description } : schema

  if (type instanceof z.ZodObject) {
    const shape = type.shape as Record<string, z.ZodTypeAny>
    const required = Object.keys(shape).filter((key) => !shape[key].isOptional())
    return {
      type: 'object',
      properties: Object.fromEntries(
        Object.entries(shape).map(([key, value]) => [key, jsonSchema(value)])
      ),
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    }
  }
  if (type instanceof z.ZodOptional) return described(jsonSchema(type.unwrap()))
  if (type instanceof z.ZodDefault) {
    return described({
      ...jsonSchema(type.removeDefault()),
      default: type._def.defaultValue(),
    })
  }
  if (type instanceof z.ZodEffects) return described(jsonSchema(type.innerType()))
  if (type instanceof z.ZodString) return described({ type: 'string' })
  if (type instanceof z.ZodBoolean) return described({ type: 'boolean' })
  if (type instanceof z.ZodNumber) {
    return described({
      type: type.isInt ? 'integer' : 'number',
      ...(type.minValue !== null ? { minimum: type.minValue } : {}),
      ...(type.maxValue !== null ? { maximum: type.maxValue } : {}),
    })
  }
  if (type instanceof z.ZodEnum) return described({ type: 'string', enum: type.options })
  if (type instanceof z.ZodArray) return described({ type: 'array', items: jsonSchema(type.element) })
  if (type instanceof z.ZodRecord) {
    return described({ type: 'object', additionalProperties: jsonSchema(type.element) })
  }
  throw new Error(`No JSON Schema for ${type.constructor.name}`)
}
