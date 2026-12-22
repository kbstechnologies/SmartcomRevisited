import { useEffect, useState } from 'react'
import { useStore } from '../store/useStore'
import { call, messageOf } from '../lib/api'
import { groupTree } from '../lib/groupTree'
import {
  CHANGING,
  PERMISSIONS,
  TokenInputSchema,
  type AccessToken,
  type ApiState,
  type Permission,
  type TokenInput,
} from '@shared/access'
import type { TaskState } from '@shared/automation'

const button =
  'px-3 py-1.5 text-xs rounded border border-gray-500 text-gray-200 hover:bg-gray-600 disabled:opacity-40'
const input = 'px-2 py-1 rounded bg-gray-800 border border-gray-600 text-xs text-gray-100'

const READ_ONLY = (Object.keys(PERMISSIONS) as Permission[]).filter(
  (name) => !CHANGING.includes(name)
)
const newToken = (): TokenInput => ({
  name: '',
  permissions: READ_ONLY,
  scope: { kind: 'some', profileIds: [], groupIds: [] },
  taskIds: [],
  commands: [],
  expiresAt: null,
})

/** The local API and MCP server: on or off, and who may use it for what. */
export default function ApiSettings() {
  const [state, setState] = useState<ApiState | null>(null)
  const [port, setPort] = useState('')
  const [editing, setEditing] = useState<{ id?: string; token: TokenInput } | null>(null)
  const [secret, setSecret] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const show = (next: ApiState) => {
    setState(next)
    setPort(String(next.port))
  }
  useEffect(() => {
    call<ApiState>('api:state').then(show, (reason) => setError(messageOf(reason)))
  }, [])
  if (!state) return error ? <p className="text-xs text-red-300">{error}</p> : null

  const attempt = (work: Promise<ApiState>) => {
    setError(null)
    work.then(show, (reason) => setError(messageOf(reason)))
  }
  const url = `http://127.0.0.1:${state.port}`

  return (
    // Inside the settings form, where Enter would save and close it.
    <div
      className="space-y-5 text-xs text-gray-200"
      onKeyDown={(event) =>
        event.key === 'Enter' &&
        (event.target as HTMLElement).tagName === 'INPUT' &&
        event.preventDefault()
      }
    >
      <div>
        <h3 className="text-lg font-medium text-white mb-1">API and AI assistants</h3>
        <p className="text-gray-400">
          Lets programs on this computer use SmartCOM: scripts, monitoring, and AI assistants that
          speak MCP. Each needs its own token, and can only do what that token allows.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={state.enabled}
            onChange={(event) =>
              attempt(call('api:configure', { enabled: event.target.checked, port: Number(port) }))
            }
          />
          Turn on the API
        </label>
        <label className="flex items-center gap-2">
          Port
          <input
            type="number"
            value={port}
            onChange={(event) => setPort(event.target.value)}
            onBlur={() =>
              Number(port) !== state.port &&
              attempt(call('api:configure', { enabled: state.enabled, port: Number(port) }))
            }
            className={`${input} w-20`}
          />
        </label>
        <span className={state.error ? 'text-red-300' : 'text-gray-400'}>
          {state.error ?? (state.running ? `Running at ${url}` : 'Off')}
        </span>
      </div>

      {secret && (
        <div className="rounded border border-amber-600 p-3 space-y-2">
          <p className="text-amber-200">Copy this now. It is not shown again.</p>
          <Copyable label="Token" text={secret} />
          <Copyable
            label="For an AI assistant (MCP settings)"
            text={JSON.stringify(
              {
                mcpServers: {
                  smartcom: {
                    type: 'http',
                    url: `${url}/mcp`,
                    headers: { Authorization: `Bearer ${secret}` },
                  },
                },
              },
              null,
              2
            )}
          />
          <button type="button" onClick={() => setSecret(null)} className={button}>
            I have it
          </button>
        </div>
      )}

      {editing ? (
        <TokenForm
          initial={editing.token}
          isNew={!editing.id}
          onCancel={() => setEditing(null)}
          onSave={async (token) => {
            if (editing.id) {
              show(await call<ApiState>('api:update-token', { id: editing.id, token }))
            } else {
              const made = await call<{ secret: string; state: ApiState }>('api:create-token', token)
              show(made.state)
              setSecret(made.secret)
            }
            setEditing(null)
          }}
        />
      ) : (
        <div className="space-y-2">
          {state.tokens.map((token) => (
            <TokenRow
              key={token.id}
              token={token}
              onEdit={() => setEditing({ id: token.id, token })}
              onDelete={() => attempt(call('api:delete-token', { id: token.id }))}
            />
          ))}
          <button type="button" onClick={() => setEditing({ token: newToken() })} className={button}>
            Add a token
          </button>
        </div>
      )}
      {error && <p className="text-red-300">{error}</p>}
    </div>
  )
}

function Copyable({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div>
      <div className="flex items-center justify-between pb-1 text-gray-300">
        {label}
        <button
          type="button"
          onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true))}
          className="text-blue-300 hover:text-blue-200"
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="p-2 rounded bg-gray-900 font-mono text-[11px] whitespace-pre-wrap break-all">
        {text}
      </pre>
    </div>
  )
}

function TokenRow({
  token,
  onEdit,
  onDelete,
}: {
  token: AccessToken
  onEdit: () => void
  onDelete: () => void
}) {
  const [deleting, setDeleting] = useState(false)
  const expired = token.expiresAt !== null && Date.parse(token.expiresAt) <= Date.now()
  const changes = token.permissions.filter((name) => CHANGING.includes(name))
  return (
    <div className="flex items-center gap-3 rounded border border-gray-600 px-3 py-2">
      <div className="flex-1 min-w-0">
        <div className="text-gray-100">{token.name}</div>
        <div className="text-gray-400">
          {[
            expired ? 'Expired' : changes.length > 0 ? 'Can make changes' : 'Read only',
            token.scope.kind === 'all' ? 'Every server' : 'Chosen servers',
            token.lastUsedAt
              ? `Used ${new Date(token.lastUsedAt).toLocaleString()}`
              : 'Never used',
          ].join(', ')}
        </div>
      </div>
      <button type="button" onClick={onEdit} className={button}>
        Edit
      </button>
      {deleting ? (
        <button
          type="button"
          onClick={onDelete}
          className="px-3 py-1.5 rounded bg-red-700 text-white hover:bg-red-600"
        >
          Delete this token
        </button>
      ) : (
        <button type="button" onClick={() => setDeleting(true)} className={button}>
          Delete…
        </button>
      )}
    </div>
  )
}

function TokenForm({
  initial,
  isNew,
  onSave,
  onCancel,
}: {
  initial: TokenInput
  isNew: boolean
  onSave: (token: TokenInput) => Promise<void>
  onCancel: () => void
}) {
  const profiles = useStore((state) => state.profiles).filter((p) => p.transport === 'ssh')
  const groups = useStore((state) => state.connectionGroups)
  const [token, setToken] = useState(initial)
  const [commands, setCommands] = useState(initial.commands.join('\n'))
  const [tasks, setTasks] = useState<TaskState[]>([])
  const [error, setError] = useState<string | null>(null)
  const { scope } = token

  useEffect(() => {
    void useStore.getState().loadConnectionGroups()
    call<TaskState[]>('automation:list').then(setTasks, () => undefined)
  }, [])

  const change = (next: Partial<TokenInput>) => setToken((current) => ({ ...current, ...next }))
  const toggle = <T,>(list: T[], item: T) =>
    list.includes(item) ? list.filter((other) => other !== item) : [...list, item]
  const allow = (name: Permission) => {
    const permissions = toggle(token.permissions, name)
    // Without this it could start something and never learn how it went.
    const runs = name === 'automation:run' || name === 'commands:run'
    if (runs && permissions.includes(name) && !permissions.includes('automation:read')) {
      permissions.push('automation:read')
    }
    change({ permissions })
  }

  const save = async () => {
    setError(null)
    const parsed = TokenInputSchema.safeParse({
      ...token,
      commands: commands.split('\n').map((line) => line.trim()).filter(Boolean),
    })
    if (!parsed.success) {
      setError(parsed.error.issues[0].message)
      return
    }
    try {
      await onSave(parsed.data)
    } catch (reason) {
      setError(messageOf(reason))
    }
  }

  const permission = (name: Permission) => (
    <label key={name} className="flex items-center gap-2">
      <input
        type="checkbox"
        checked={token.permissions.includes(name)}
        onChange={() => allow(name)}
      />
      {PERMISSIONS[name]}
    </label>
  )

  return (
    <div className="rounded border border-gray-600 p-3 space-y-4">
      <div className="flex flex-wrap gap-3">
        <input
          autoFocus
          aria-label="Token name"
          placeholder="What will use it"
          value={token.name}
          onChange={(event) => change({ name: event.target.value })}
          className={`${input} flex-1`}
        />
        <select
          aria-label="Expires"
          value={token.expiresAt ?? ''}
          onChange={(event) => change({ expiresAt: event.target.value || null })}
          className={input}
        >
          <option value="">Does not expire</option>
          {token.expiresAt && (
            <option value={token.expiresAt}>
              Until {new Date(token.expiresAt).toLocaleDateString()}
            </option>
          )}
          {[7, 30, 90, 365].map((days) => {
            const at = new Date()
            at.setHours(23, 59, 0, 0)
            at.setDate(at.getDate() + days)
            return (
              <option key={days} value={at.toISOString()}>
                For {days} days
              </option>
            )
          })}
        </select>
      </div>
      <div className="grid grid-cols-2 gap-4">
        <fieldset className="space-y-1">
          <legend className="pb-1 text-gray-400">It may look at</legend>
          {READ_ONLY.map(permission)}
        </fieldset>
        <fieldset className="space-y-1">
          <legend className="pb-1 text-gray-400">It may change</legend>
          {CHANGING.map(permission)}
          <p className="pt-1 text-gray-400">
            Commands, service actions and connection changes ask you each time. Only the commands
            listed below, outside production, and the tasks you choose do not.
          </p>
        </fieldset>
      </div>
      <fieldset className="space-y-2">
        <legend className="pb-1 text-gray-400">On</legend>
        <select
          aria-label="Which servers"
          value={scope.kind}
          onChange={(event) =>
            change({
              scope:
                event.target.value === 'all'
                  ? { kind: 'all' }
                  : { kind: 'some', profileIds: [], groupIds: [] },
            })
          }
          className={input}
        >
          <option value="some">Only these servers</option>
          <option value="all">Every server, now and later</option>
        </select>
        {scope.kind === 'some' && (
          <div className="grid grid-cols-2 gap-3">
            <div className="h-32 overflow-y-auto rounded border border-gray-600 p-1">
              {profiles.map((profile) => (
                <label key={profile.id} className="flex items-center gap-2 px-1 py-0.5">
                  <input
                    type="checkbox"
                    checked={scope.profileIds.includes(profile.id!)}
                    onChange={() =>
                      change({ scope: { ...scope, profileIds: toggle(scope.profileIds, profile.id!) } })
                    }
                  />
                  <span className="truncate">{profile.name}</span>
                  {profile.details.environment === 'production' && (
                    <span className="text-[10px] text-red-300">Production</span>
                  )}
                </label>
              ))}
            </div>
            <div className="h-32 overflow-y-auto rounded border border-gray-600 p-1">
              {groups.length === 0 && <p className="p-1 text-gray-400">No groups yet.</p>}
              {groupTree(groups).map(({ group, depth }) => (
                <label
                  key={group.id}
                  className="flex items-center gap-2 px-1 py-0.5"
                  style={{ paddingLeft: 4 + depth * 14 }}
                >
                  <input
                    type="checkbox"
                    checked={scope.groupIds.includes(group.id!)}
                    onChange={() =>
                      change({ scope: { ...scope, groupIds: toggle(scope.groupIds, group.id!) } })
                    }
                  />
                  <span className="truncate">{group.name}</span>
                </label>
              ))}
            </div>
          </div>
        )}
      </fieldset>
      {token.permissions.includes('automation:run') && (
        <fieldset className="space-y-1">
          <legend className="pb-1 text-gray-400">Tasks it may run</legend>
          {tasks.length === 0 && <p>There are no tasks yet. Make one under Automation.</p>}
          {tasks.map(({ task }) => (
            <label key={task.id} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={token.taskIds.includes(task.id)}
                onChange={() => change({ taskIds: toggle(token.taskIds, task.id) })}
              />
              {task.name}
            </label>
          ))}
        </fieldset>
      )}
      {token.permissions.includes('commands:run') && (
        <label className="block space-y-1">
          <span className="text-gray-400">
            Commands it may run without asking, one on each line, exactly as written
          </span>
          <textarea
            aria-label="Approved commands"
            value={commands}
            onChange={(event) => setCommands(event.target.value)}
            rows={3}
            spellCheck={false}
            className={`${input} w-full font-mono`}
          />
        </label>
      )}
      {error && <p className="text-red-300">{error}</p>}
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => void save()}
          className="px-3 py-1.5 rounded bg-blue-600 text-white hover:bg-blue-500"
        >
          {isNew ? 'Make the token' : 'Save the token'}
        </button>
        <button type="button" onClick={onCancel} className={button}>
          Cancel
        </button>
      </div>
    </div>
  )
}
