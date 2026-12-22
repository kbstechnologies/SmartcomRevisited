import { z } from 'zod'

export const SERVICE_ACTIONS = ['start', 'stop', 'restart', 'reload'] as const
export type ServiceAction = (typeof SERVICE_ACTIONS)[number]

/** Names go to a shell command: anything unusual is refused, not quoted around. */
export const UnitSchema = z
  .string()
  .max(256)
  .regex(/^[A-Za-z0-9_@][A-Za-z0-9:_.@\\-]*$/, 'That is not a service name')

export const LogSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('service'), unit: UnitSchema }),
  z.object({ kind: z.literal('file'), path: z.string().startsWith('/', 'Give the full path') }),
  z.object({ kind: z.literal('system') }),
])
export type LogSource = z.infer<typeof LogSourceSchema>

export interface ServiceInfo {
  name: string
  description: string
  state: 'running' | 'stopped' | 'failed' | 'changing' | 'unknown'
  /** The service manager's own word, such as `exited`. */
  detail: string
  /** Whether it starts with the server, where that is known. */
  startup?: string
}

export interface ServiceResult {
  ok: boolean
  /** sudo wants the account's password before it will do this. */
  needsPassword?: boolean
  output: string
}

export interface LogFollowEvent {
  id: string
  text?: string
  ended?: boolean
  error?: string
}
