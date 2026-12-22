import { useState } from 'react'
import { TrashIcon } from '@heroicons/react/24/outline'
import { call, messageOf } from '../../lib/api'
import {
  MonitorConfigSchema,
  type CustomCheck,
  type MonitorConfig,
  type Thresholds,
} from '@shared/monitor'

const input =
  'px-2 py-1 rounded bg-gray-900 border border-gray-600 text-xs text-gray-100 focus:outline-none focus:ring-1 focus:ring-blue-500'

const LIMITS: Array<[keyof Thresholds, string]> = [
  ['cpu', 'CPU, %'],
  ['memory', 'Memory, %'],
  ['disk', 'Disk, %'],
  ['load', 'Load for each processor'],
  ['latency', 'Answer time, ms'],
]

const KINDS: Record<CustomCheck['kind'], string> = {
  http: 'Web address',
  tcp: 'Port',
  service: 'Service is running',
  database: 'Database answers',
  command: 'Command succeeds',
  prometheus: 'Prometheus query',
}

function blankCheck(kind: CustomCheck['kind']): CustomCheck {
  const base = { id: crypto.randomUUID(), name: KINDS[kind] }
  switch (kind) {
    case 'http':
      return { ...base, kind, url: 'https://', from: 'here' }
    case 'tcp':
      return { ...base, kind, host: '127.0.0.1', port: 443, from: 'server' }
    case 'service':
      return { ...base, kind, unit: '' }
    case 'database':
      return { ...base, kind, engine: 'postgres', host: '127.0.0.1' }
    case 'command':
      return { ...base, kind, command: '' }
    case 'prometheus':
      return { ...base, kind, url: 'http://', query: '', limit: { warning: 1, critical: 2 } }
  }
}

function CheckFields({
  check,
  onChange,
}: {
  check: CustomCheck
  onChange: (check: CustomCheck) => void
}) {
  const field = (
    name: string,
    label: string,
    options: { number?: boolean; wide?: boolean; optional?: boolean } = {}
  ) => (
    <input
      aria-label={label}
      placeholder={label}
      type={options.number ? 'number' : 'text'}
      value={String((check as Record<string, unknown>)[name] ?? '')}
      onChange={(event) => {
        const text = event.target.value
        const value = options.number ? (text === '' ? undefined : Number(text)) : text
        onChange({
          ...check,
          [name]: options.optional && text === '' ? undefined : value,
        } as CustomCheck)
      }}
      className={`${input} ${options.wide ? 'flex-1 min-w-[12rem]' : 'w-32'}`}
    />
  )
  const where = 'from' in check && (
    <select
      aria-label="Checked from"
      value={check.from}
      onChange={(event) => onChange({ ...check, from: event.target.value } as CustomCheck)}
      className={input}
    >
      <option value="here">from this computer</option>
      <option value="server">from the server</option>
    </select>
  )

  switch (check.kind) {
    case 'http':
      return (
        <>
          {field('url', 'Address', { wide: true })}
          {field('expectStatus', 'Status, any OK', { number: true, optional: true })}
          {field('contains', 'Must contain', { optional: true })}
          {where}
        </>
      )
    case 'tcp':
      return (
        <>
          {field('host', 'Host')}
          {field('port', 'Port', { number: true })}
          {where}
        </>
      )
    case 'service':
      return field('unit', 'Service name', { wide: true })
    case 'database':
      return (
        <>
          <select
            aria-label="Database"
            value={check.engine}
            onChange={(event) => onChange({ ...check, engine: event.target.value } as CustomCheck)}
            className={input}
          >
            <option value="postgres">PostgreSQL</option>
            <option value="mysql">MySQL or MariaDB</option>
            <option value="redis">Redis</option>
            <option value="mongodb">MongoDB (port only)</option>
            <option value="sqlserver">SQL Server (port only)</option>
          </select>
          {field('host', 'Host, seen from the server')}
          {field('port', 'Usual port', { number: true, optional: true })}
        </>
      )
    case 'command':
      return field('command', 'Exit 0 healthy, 1 warning, 2 critical', { wide: true })
    case 'prometheus':
      return (
        <>
          {field('url', 'Prometheus address', { wide: true })}
          {field('query', 'Query', { wide: true })}
          {(['warning', 'critical'] as const).map((level) => (
            <input
              key={level}
              type="number"
              aria-label={`${level} from`}
              title={`${level} from`}
              value={check.limit[level]}
              onChange={(event) =>
                onChange({
                  ...check,
                  limit: { ...check.limit, [level]: Number(event.target.value) },
                })
              }
              className={`${input} w-20`}
            />
          ))}
        </>
      )
  }
}

/** What is checked on one or more servers, how often, and when to worry. */
export default function WatchTab({
  profileIds,
  initial,
  onSaved,
}: {
  profileIds: string[]
  initial: MonitorConfig
  onSaved: () => void
}) {
  const [config, setConfig] = useState(initial)
  const [watched, setWatched] = useState(initial.watchServices.join(', '))
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const change = (next: Partial<MonitorConfig>) => {
    setSaved(false)
    setConfig({ ...config, ...next })
  }

  const save = async () => {
    setError(null)
    const parsed = MonitorConfigSchema.safeParse({
      ...config,
      watchServices: watched
        .split(/[\s,]+/)
        .map((name) => name.trim())
        .filter(Boolean),
    })
    if (!parsed.success) {
      setError(parsed.error.issues[0].message)
      return
    }
    try {
      await call('servers:configure', { profileIds, config: parsed.data })
      setSaved(true)
      onSaved()
    } catch (reason) {
      setError(messageOf(reason))
    }
  }

  return (
    <div className="space-y-5 text-xs text-gray-200 max-w-3xl">
      <div className="flex flex-wrap items-center gap-3">
        <select
          aria-label="Watch"
          value={config.mode}
          onChange={(event) => change({ mode: event.target.value as MonitorConfig['mode'] })}
          className={input}
        >
          <option value="off">Do not watch</option>
          <option value="port">Watch the port only (switches, appliances)</option>
          <option value="full">Watch everything (Linux servers)</option>
        </select>
        <label className="flex items-center gap-1.5">
          every
          <input
            type="number"
            min={15}
            value={config.intervalSeconds}
            onChange={(event) => change({ intervalSeconds: Number(event.target.value) })}
            className={`${input} w-20`}
          />
          seconds
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={config.notify}
            onChange={(event) => change({ notify: event.target.checked })}
          />
          Notify me about problems
        </label>
      </div>
      <p className="text-gray-400">
        Watching signs in with the saved credentials, or uses a terminal already open.
        A server that asks for a code each time can only be fully watched while a terminal is open.
      </p>

      <table>
        <thead>
          <tr className="text-gray-400 text-left">
            <th className="font-medium pr-6 pb-1">Limit</th>
            <th className="font-medium pr-3 pb-1">Warning from</th>
            <th className="font-medium pb-1">Critical from</th>
          </tr>
        </thead>
        <tbody>
          {LIMITS.map(([name, label]) => (
            <tr key={name}>
              <td className="pr-6 py-0.5">{label}</td>
              {(['warning', 'critical'] as const).map((level) => (
                <td key={level} className="pr-3 py-0.5">
                  <input
                    type="number"
                    step="any"
                    min={0}
                    aria-label={`${label}, ${level}`}
                    value={config.thresholds[name][level]}
                    onChange={(event) =>
                      change({
                        thresholds: {
                          ...config.thresholds,
                          [name]: {
                            ...config.thresholds[name],
                            [level]: Number(event.target.value),
                          },
                        },
                      })
                    }
                    className={`${input} w-24`}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>

      <label className="block space-y-1">
        <span>Services that must be running</span>
        <input
          value={watched}
          onChange={(event) => {
            setSaved(false)
            setWatched(event.target.value)
          }}
          placeholder="nginx, postgresql"
          className={`${input} w-full`}
        />
      </label>

      <div className="space-y-2">
        {config.checks.map((check) => (
          <div key={check.id} className="flex flex-wrap items-center gap-2">
            <input
              aria-label="Check name"
              value={check.name}
              onChange={(event) =>
                change({
                  checks: config.checks.map((item) =>
                    item.id === check.id ? { ...item, name: event.target.value } : item
                  ),
                })
              }
              className={`${input} w-40`}
            />
            <CheckFields
              check={check}
              onChange={(next) =>
                change({
                  checks: config.checks.map((item) => (item.id === check.id ? next : item)),
                })
              }
            />
            <button
              onClick={() => change({ checks: config.checks.filter((item) => item !== check) })}
              title={`Remove ${check.name}`}
              className="p-1 rounded text-gray-400 hover:bg-gray-700"
            >
              <TrashIcon className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
        <select
          aria-label="Add a check"
          value=""
          onChange={(event) =>
            change({
              checks: [...config.checks, blankCheck(event.target.value as CustomCheck['kind'])],
            })
          }
          className={input}
        >
          <option value="" disabled>
            Add a check…
          </option>
          {Object.entries(KINDS).map(([kind, label]) => (
            <option key={kind} value={kind}>
              {label}
            </option>
          ))}
        </select>
      </div>

      {error && <p className="text-red-300">{error}</p>}
      <div className="flex items-center gap-3">
        <button
          onClick={() => void save()}
          className="px-3 py-1.5 rounded bg-blue-600 text-white hover:bg-blue-500"
        >
          {profileIds.length > 1 ? `Save for ${profileIds.length} servers` : 'Save'}
        </button>
        {saved && <span className="text-gray-400">Saved</span>}
      </div>
    </div>
  )
}
