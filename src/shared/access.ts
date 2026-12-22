import { z } from 'zod'

/** Who may use the API, and for what. */

export const PERMISSIONS = {
  'servers:read': 'See servers and their inventory',
  'health:read': 'See health and run health checks',
  'alerts:read': 'See alerts',
  'services:read': 'See services and their state',
  'logs:read': 'Read service and system logs',
  'automation:read': 'See tasks and what they did',
  'metrics:read': 'Collect metrics (Prometheus)',
  'automation:run': 'Run the tasks chosen below',
  'commands:run': 'Run commands',
  'services:control': 'Start, stop, restart and reload services',
  'connections:write': 'Add and change connections and groups',
} as const
export type Permission = keyof typeof PERMISSIONS

/** These change something; the rest only look. */
export const CHANGING: Permission[] = [
  'automation:run',
  'commands:run',
  'services:control',
  'connections:write',
]

export const TokenInputSchema = z.object({
  name: z.string().trim().min(1, 'Say what will use it').max(80),
  permissions: z
    .array(z.enum(Object.keys(PERMISSIONS) as [Permission, ...Permission[]]))
    .min(1, 'Choose at least one permission'),
  /** Every server, or only these. New servers are not added to a list by themselves. */
  scope: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('all') }),
    z.object({
      kind: z.literal('some'),
      profileIds: z.array(z.string()),
      groupIds: z.array(z.string()),
    }),
  ]),
  /** Tasks it may run. */
  taskIds: z.array(z.string()).default([]),
  /** Commands it may run without asking each time, exactly as written. */
  commands: z.array(z.string().min(1)).default([]),
  expiresAt: z.string().datetime().nullable().default(null),
})
export type TokenInput = z.infer<typeof TokenInputSchema>

export interface AccessToken extends TokenInput {
  id: string
  createdAt: string
  lastUsedAt?: string
}

export interface ApiState {
  enabled: boolean
  running: boolean
  port: number
  error?: string
  tokens: AccessToken[]
}

export const TunnelSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, 'Give the tunnel a name'),
  profileId: z.string(),
  localPort: z.number().int().min(1).max(65535),
  remoteHost: z.string().trim().min(1).default('127.0.0.1'),
  remotePort: z.number().int().min(1).max(65535),
})
export type Tunnel = z.infer<typeof TunnelSchema>

export interface TunnelState extends Tunnel {
  id: string
  open: boolean
  connections: number
  error?: string
}

export interface LockState {
  /** A passphrase has been set. */
  configured: boolean
  locked: boolean
  /** Minutes without use before locking. 0 never. */
  idleMinutes: number
  onScreenLock: boolean
  atStart: boolean
}
