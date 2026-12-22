import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { ArrowPathIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { clsx } from 'clsx'
import { useStore } from '../../store/useStore'
import { useServers } from '../../store/useServers'
import { call, messageOf } from '../../lib/api'
import { formatSftpBytes } from '@shared/sftp'
import {
  formatUptime,
  MonitorConfigSchema,
  type HealthSample,
  type HostMetrics,
} from '@shared/monitor'
import type { Profile } from '@shared/types'
import RunCommand from '../automation/RunCommand'
import AccessTab from './AccessTab'
import AlertSettings from './AlertSettings'
import HealthBadge, { ORDER, shownState, stateLabel } from './HealthBadge'
import LogViewer from './LogViewer'
import ServicesTab from './ServicesTab'
import TrendChart, { type Point } from './TrendChart'
import WatchTab from './WatchTab'

type Tab = 'health' | 'inventory' | 'services' | 'logs' | 'watch' | 'access'
const TABS: Array<[Tab, string]> = [
  ['health', 'Health'],
  ['inventory', 'Inventory'],
  ['services', 'Services'],
  ['logs', 'Logs'],
  ['watch', 'Watching'],
  ['access', 'VS Code and tunnels'],
]
const button =
  'inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-gray-600 text-gray-200 hover:bg-gray-700 disabled:opacity-40'

const ago = (iso: string | undefined): string => {
  if (!iso) return 'Never'
  const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000)
  if (seconds < 60) return 'Just now'
  return `${formatUptime(seconds)} ago`
}
const percent = (value: number | undefined) => (value === undefined ? '' : `${Math.round(value)}%`)
const fullest = (metrics: HostMetrics | undefined) =>
  metrics?.disks.length
    ? Math.max(...metrics.disks.map((disk) => (disk.usedBytes / disk.sizeBytes) * 100))
    : undefined

function HealthTab({ profileId }: { profileId: string }) {
  const status = useServers((state) => state.servers[profileId])
  const [hours, setHours] = useState(24)
  const [history, setHistory] = useState<HealthSample[]>([])
  const [error, setError] = useState<string | null>(null)
  const at = status?.sample?.at

  useEffect(() => {
    call<HealthSample[]>('servers:history', { profileId, hours }).then(setHistory, (reason) =>
      setError(messageOf(reason))
    )
  }, [profileId, hours, at])

  const to = Date.now()
  const from = to - hours * 3_600_000
  const points = (value: (sample: HealthSample) => number | undefined): Point[] =>
    history.map((sample) => ({ at: Date.parse(sample.at), value: value(sample) ?? null }))
  const speed = (value: number) => `${formatSftpBytes(value)}/s`
  const whole = (value: number) => `${Math.round(value)}%`
  const sample = status?.sample
  const metrics = sample?.metrics
  const range = { from, to }

  return (
    <div className="space-y-4 text-xs">
      {error && <p className="text-red-300">{error}</p>}
      {!sample && (
        <p className="text-gray-400">
          No checks yet. Use Check now, or turn on Watching to check regularly.
        </p>
      )}
      {sample?.error && <p className="text-red-300">{sample.error}</p>}
      {sample && sample.findings.length > 0 && (
        <ul className="grid grid-cols-2 gap-x-6 gap-y-1">
          {sample.findings.map((finding) => (
            <li key={finding.key} className="flex gap-2 text-gray-200 min-w-0">
              <HealthBadge state={finding.state} compact />
              <span className="truncate" title={finding.message}>
                {finding.message}
              </span>
            </li>
          ))}
        </ul>
      )}
      {metrics?.uptimeSeconds !== undefined && (
        <p className="text-gray-400">Running for {formatUptime(metrics.uptimeSeconds)}</p>
      )}
      <div className="flex gap-1">
        {([1, 24, 24 * 7] as const).map((value) => (
          <button
            key={value}
            onClick={() => setHours(value)}
            className={clsx(
              'px-2 py-1 rounded',
              hours === value ? 'bg-gray-700 text-white' : 'text-gray-400 hover:text-gray-200'
            )}
          >
            {value === 1 ? 'Hour' : value === 24 ? 'Day' : 'Week'}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-3">
        <TrendChart {...range} title="CPU" max={100} format={whole} points={points((s) => s.metrics?.cpuPercent)} />
        <TrendChart {...range} title="Memory" max={100} format={whole} points={points((s) => s.metrics?.memoryPercent)} />
        <TrendChart {...range} title="Fullest disk" max={100} format={whole} points={points((s) => fullest(s.metrics))} />
        <TrendChart {...range} title="Load" format={(v) => v.toFixed(2)} points={points((s) => s.metrics?.load1)} />
        <TrendChart {...range} title="Received" format={speed} points={points((s) => s.metrics?.rxBytesPerSecond)} />
        <TrendChart {...range} title="Sent" format={speed} points={points((s) => s.metrics?.txBytesPerSecond)} />
        <TrendChart {...range} title="Answer time" format={(v) => `${Math.round(v)} ms`} points={points((s) => s.latencyMs)} />
      </div>
    </div>
  )
}

function InventoryTab({ profile }: { profile: Profile }) {
  const status = useServers((state) => state.servers[profile.id!])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const facts = status?.facts
  const { details } = profile

  const refresh = async () => {
    setBusy(true)
    setError(null)
    try {
      await call('servers:refresh-facts', { profileId: profile.id })
    } catch (reason) {
      setError(messageOf(reason))
    } finally {
      setBusy(false)
    }
  }

  const rows: Array<[string, ReactNode]> = [
    ['Address', profile.host],
    ['Hostname', facts?.hostname],
    ['Operating system', facts?.os],
    ['Kernel', facts?.kernel],
    ['Architecture', facts?.architecture],
    ['Processor', facts?.cpus && `${facts.cpus} × ${facts.cpuModel ?? 'processor'}`],
    ['Memory', facts?.memoryTotalBytes && formatSftpBytes(facts.memoryTotalBytes)],
    ['Company', details.company],
    ['Environment', details.environment],
    ['Role', details.role],
    ['Location', details.location],
    ['Region', details.region],
    ['Provider', details.provider],
    ['Instance', details.instanceId],
    [
      'Reached by',
      { direct: 'SSH', jump: 'SSH through a jump host', ssm: 'AWS Session Manager', unsupported: 'A method this version does not know' }[
        profile.route?.kind ?? 'direct'
      ],
    ],
    ['Last connected', ago(status?.lastConnectedAt)],
    ['Last answered a check', ago(status?.lastHealthyAt)],
    ...Object.entries(details.fields),
    ['Notes', details.notes && <span className="whitespace-pre-wrap">{details.notes}</span>],
  ]

  return (
    <div className="space-y-4 text-xs">
      <div className="flex items-center gap-3">
        <button onClick={() => void refresh()} disabled={busy} className={button}>
          <ArrowPathIcon className="w-3.5 h-3.5" />
          {busy ? 'Collecting…' : 'Collect from server'}
        </button>
        <span className="text-gray-400">
          {facts ? `Collected ${ago(facts.collectedAt).toLowerCase()}` : 'Not collected yet'}
        </span>
      </div>
      {error && <p className="text-red-300">{error}</p>}
      <dl className="grid grid-cols-[10rem_1fr] gap-y-1">
        {rows
          .filter(([, value]) => value)
          .map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-gray-400">{label}</dt>
              <dd className="text-gray-100 break-words">{value}</dd>
            </div>
          ))}
      </dl>
      {facts && facts.interfaces.length > 0 && (
        <table className="w-full">
          <thead>
            <tr className="text-left text-gray-400">
              <th className="font-medium py-1">Network interface</th>
              <th className="font-medium">Addresses</th>
              <th className="font-medium">MAC</th>
            </tr>
          </thead>
          <tbody>
            {facts.interfaces.map((nic) => (
              <tr key={nic.name} className="border-t border-gray-700/60 text-gray-200">
                <td className="py-1">{nic.name}</td>
                <td className="font-mono">{nic.addresses.join(', ')}</td>
                <td className="font-mono">{nic.mac}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {facts && facts.disks.length > 0 && (
        <table className="w-full">
          <thead>
            <tr className="text-left text-gray-400">
              <th className="font-medium py-1">Storage</th>
              <th className="font-medium">Device</th>
              <th className="font-medium text-right">Used</th>
              <th className="font-medium text-right">Size</th>
            </tr>
          </thead>
          <tbody>
            {facts.disks.map((disk) => (
              <tr key={disk.mount} className="border-t border-gray-700/60 text-gray-200">
                <td className="py-1">{disk.mount}</td>
                <td className="font-mono">{disk.device}</td>
                <td className="text-right tabular-nums">{formatSftpBytes(disk.usedBytes)}</td>
                <td className="text-right tabular-nums">{formatSftpBytes(disk.sizeBytes)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {facts && facts.services.length > 0 && (
        <details>
          <summary className="cursor-pointer text-gray-300">
            {facts.services.length} installed services
          </summary>
          <p className="pt-1 text-gray-400">{facts.services.join(', ')}</p>
        </details>
      )}
    </div>
  )
}

function LogsTab({ profileId }: { profileId: string }) {
  const [path, setPath] = useState('')
  const [opened, setOpened] = useState('')
  return (
    <div className="flex flex-col h-full min-h-0 gap-2">
      <form
        onSubmit={(event) => {
          event.preventDefault()
          setOpened(path.trim())
        }}
        className="flex gap-2"
      >
        <input
          aria-label="Log file"
          value={path}
          onChange={(event) => setPath(event.target.value)}
          placeholder="/var/log/app.log, or leave empty for the system log"
          className="flex-1 px-2 py-1 rounded bg-gray-900 border border-gray-600 text-xs font-mono text-gray-100"
        />
        <button className={button}>Open</button>
      </form>
      <div className="flex-1 min-h-0">
        <LogViewer
          profileId={profileId}
          source={opened ? { kind: 'file', path: opened } : { kind: 'system' }}
        />
      </div>
    </div>
  )
}

/** Every server at a glance, and each one in detail. */
export default function ServersPanel({ onClose }: { onClose: () => void }) {
  const profiles = useStore((state) => state.profiles)
  const openSession = useStore((state) => state.openSession)
  const { servers, alerts, load } = useServers()
  const [selected, setSelected] = useState<string | null>(null)
  const [ticked, setTicked] = useState<Set<string>>(new Set())
  const [tab, setTab] = useState<Tab>('health')
  const [query, setQuery] = useState('')
  const [only, setOnly] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // A connection added since the last look has no entry yet.
  useEffect(() => void load().catch(() => undefined), [profiles, load])

  const rows = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    return profiles
      .filter((profile) => profile.transport === 'ssh')
      .map((profile) => {
        const status = servers[profile.id!]
        return { profile, status, state: shownState(status) }
      })
      .filter(({ profile, status }) => {
        const { fields, ...details } = profile.details
        const text = [
          profile.name,
          profile.host,
          ...(profile.tags ?? []),
          ...Object.values(details),
          ...Object.values(fields),
          status?.facts?.hostname,
          status?.facts?.os,
          ...(status?.facts?.interfaces.flatMap((nic) => nic.addresses) ?? []),
        ]
          .join(' ')
          .toLowerCase()
        return words.every((word) => text.includes(word))
      })
      .sort(
        (a, b) =>
          ORDER.indexOf(a.state) - ORDER.indexOf(b.state) ||
          a.profile.name.localeCompare(b.profile.name)
      )
  }, [profiles, servers, query])

  const counts = ORDER.map((state) => ({
    state,
    count: rows.filter((row) => row.state === state).length,
  })).filter(({ count }) => count > 0)
  const shown = only ? rows.filter((row) => row.state === only) : rows
  const current = profiles.find((profile) => profile.id === selected)
  const open = alerts.filter((alert) => !alert.resolvedAt)

  const connect = async (profileId: string) => {
    try {
      await openSession(profileId)
      onClose()
    } catch (reason) {
      setError(messageOf(reason))
    }
  }
  const check = async (ids: string[]) => {
    setError(null)
    const results = await Promise.allSettled(
      ids.map((profileId) => call('servers:check', { profileId }))
    )
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failed) setError(messageOf(failed.reason))
  }

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-7xl h-[92vh] flex flex-col rounded-lg bg-gray-800 border border-gray-700 shadow-xl">
        <div className="flex items-center gap-3 px-4 py-3 border-b border-gray-700">
          <h2 className="text-sm font-medium text-gray-100">Servers</h2>
          {counts.map(({ state, count }) => (
            <button
              key={state}
              onClick={() => setOnly(only === state ? null : state)}
              aria-pressed={only === state}
              title={`Show only: ${stateLabel(state)}`}
              className={clsx(
                'inline-flex items-center gap-1.5 px-2 py-1 rounded text-xs',
                only === state ? 'bg-gray-700' : 'hover:bg-gray-700/60'
              )}
            >
              <span className="text-gray-100 tabular-nums">{count}</span>
              <HealthBadge state={state} />
            </button>
          ))}
          <div className="flex-1" />
          <input
            type="search"
            aria-label="Find a server"
            placeholder="Name, address, company, OS…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="w-64 px-2 py-1 rounded bg-gray-900 border border-gray-600 text-xs text-gray-100"
          />
          <button onClick={onClose} aria-label="Close" className="p-1 rounded hover:bg-gray-700 text-gray-400">
            <XMarkIcon className="w-4 h-4" />
          </button>
        </div>
        {error && <p className="px-4 py-2 text-xs text-red-300 border-b border-gray-700">{error}</p>}

        <div className="flex-1 min-h-0 flex">
          <div className={clsx('min-h-0 overflow-auto', current || ticked.size > 1 ? 'w-[22rem] shrink-0' : 'flex-1')}>
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-gray-800 text-left text-gray-400">
                <tr>
                  <th className="w-8 px-2 py-1.5">
                    <input
                      type="checkbox"
                      aria-label="Select all servers"
                      checked={shown.length > 0 && shown.every((row) => ticked.has(row.profile.id!))}
                      onChange={(event) =>
                        setTicked(
                          event.target.checked
                            ? new Set(shown.map((row) => row.profile.id!))
                            : new Set()
                        )
                      }
                    />
                  </th>
                  <th className="px-2 font-medium">Server</th>
                  <th className="px-2 font-medium">State</th>
                  {!current && ticked.size < 2 && (
                    <>
                      <th className="px-2 font-medium">Operating system</th>
                      <th className="px-2 font-medium text-right">CPU</th>
                      <th className="px-2 font-medium text-right">Memory</th>
                      <th className="px-2 font-medium text-right">Disk</th>
                      <th className="px-2 font-medium">Running for</th>
                      <th className="px-2 font-medium">Checked</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {shown.map(({ profile, status, state }) => {
                  const metrics = status?.sample?.metrics
                  return (
                    <tr
                      key={profile.id}
                      onClick={() => setSelected(profile.id!)}
                      onDoubleClick={() => void connect(profile.id!)}
                      title="Double-click to connect"
                      className={clsx(
                        'border-t border-gray-700/60 cursor-pointer',
                        selected === profile.id ? 'bg-gray-700' : 'hover:bg-gray-700/40'
                      )}
                    >
                      <td className="px-2 py-1.5" onClick={(event) => event.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${profile.name}`}
                          checked={ticked.has(profile.id!)}
                          onChange={() => {
                            const next = new Set(ticked)
                            if (!next.delete(profile.id!)) next.add(profile.id!)
                            setTicked(next)
                          }}
                        />
                      </td>
                      <td className="px-2">
                        <div className="text-gray-100">
                          {profile.name}
                          {profile.details.environment === 'production' && (
                            <span className="ml-1.5 text-[10px] text-red-300">Production</span>
                          )}
                        </div>
                        <div className="text-gray-400">{profile.details.company ?? profile.host}</div>
                      </td>
                      <td className="px-2">
                        <HealthBadge state={state} />
                      </td>
                      {!current && ticked.size < 2 && (
                        <>
                          <td className="px-2 text-gray-300">{status?.facts?.os}</td>
                          <td className="px-2 text-right tabular-nums text-gray-200">{percent(metrics?.cpuPercent)}</td>
                          <td className="px-2 text-right tabular-nums text-gray-200">{percent(metrics?.memoryPercent)}</td>
                          <td className="px-2 text-right tabular-nums text-gray-200">{percent(fullest(metrics))}</td>
                          <td className="px-2 text-gray-300">
                            {metrics?.uptimeSeconds !== undefined && formatUptime(metrics.uptimeSeconds)}
                          </td>
                          <td className="px-2 text-gray-400">
                            {status?.checking ? 'Checking…' : status?.sample && ago(status.sample.at)}
                          </td>
                        </>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
            {shown.length === 0 && (
              <p className="p-6 text-center text-xs text-gray-400">
                {query || only ? 'No server matches.' : 'No SSH connections yet.'}
              </p>
            )}
          </div>

          {ticked.size > 1 ? (
            <div className="flex-1 min-w-0 border-l border-gray-700 p-4 overflow-y-auto space-y-4">
              <div className="flex items-center gap-2">
                <h3 className="flex-1 text-sm text-gray-100">{ticked.size} servers selected</h3>
                <button onClick={() => void check([...ticked])} className={button}>
                  Check now
                </button>
                <button onClick={() => setTicked(new Set())} className={button}>
                  Clear selection
                </button>
              </div>
              <RunCommand profileIds={[...ticked]} />
              <h4 className="pt-2 text-xs text-gray-300">Watching</h4>
              <WatchTab
                key={[...ticked].join()}
                profileIds={[...ticked]}
                initial={
                  servers[[...ticked][0]]?.config ?? MonitorConfigSchema.parse({ mode: 'full' })
                }
                onSaved={() => undefined}
              />
            </div>
          ) : current ? (
            <div className="flex-1 min-w-0 border-l border-gray-700 flex flex-col min-h-0">
              <div className="flex items-center gap-2 px-4 pt-3">
                <h3 className="text-sm text-gray-100 truncate">{current.name}</h3>
                <HealthBadge state={shownState(servers[current.id!])} />
                <div className="flex-1" />
                <button
                  onClick={() => void check([current.id!])}
                  disabled={servers[current.id!]?.checking}
                  className={button}
                >
                  {servers[current.id!]?.checking ? 'Checking…' : 'Check now'}
                </button>
                <button
                  onClick={() => void connect(current.id!)}
                  className="px-2.5 py-1 text-xs rounded bg-blue-600 text-white hover:bg-blue-500"
                >
                  Connect
                </button>
                <button onClick={() => setSelected(null)} aria-label="Close details" className={button}>
                  <XMarkIcon className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="flex gap-1 px-4 pt-2 border-b border-gray-700">
                {TABS.map(([name, label]) => (
                  <button
                    key={name}
                    onClick={() => setTab(name)}
                    className={clsx(
                      'px-2.5 py-1.5 text-xs border-b-2',
                      tab === name
                        ? 'border-blue-500 text-white'
                        : 'border-transparent text-gray-400 hover:text-gray-200'
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div key={current.id} className="flex-1 min-h-0 overflow-y-auto p-4">
                {tab === 'health' && <HealthTab profileId={current.id!} />}
                {tab === 'inventory' && <InventoryTab profile={current} />}
                {tab === 'services' && <ServicesTab profile={current} />}
                {tab === 'access' && <AccessTab profileId={current.id!} />}
                {tab === 'logs' && <LogsTab profileId={current.id!} />}
                {tab === 'watch' && servers[current.id!] && (
                  <WatchTab
                    profileIds={[current.id!]}
                    initial={servers[current.id!].config}
                    onSaved={() => undefined}
                  />
                )}
              </div>
            </div>
          ) : (
            <div className="w-80 shrink-0 border-l border-gray-700 p-4 overflow-y-auto space-y-3">
              <h3 className="text-sm text-gray-100">Alerts</h3>
              {alerts.length === 0 && <p className="text-xs text-gray-400">Nothing to report.</p>}
              {[...open, ...alerts.filter((alert) => alert.resolvedAt).slice(0, 30)].map((alert) => (
                <div key={alert.id} className={clsx('text-xs', alert.resolvedAt && 'opacity-60')}>
                  <div className="flex items-center gap-1.5">
                    <HealthBadge state={alert.resolvedAt ? 'ok' : alert.severity} compact />
                    <button
                      onClick={() => {
                        setSelected(alert.profileId)
                        setTab('health')
                      }}
                      className="flex-1 text-left truncate text-gray-100 hover:underline"
                    >
                      {alert.profileName}
                    </button>
                    {!alert.resolvedAt &&
                      (alert.acknowledgedAt ? (
                        <span className="text-gray-400">Seen</span>
                      ) : (
                        <button
                          onClick={() => void call('alerts:acknowledge', { id: alert.id })}
                          className="text-blue-300 hover:text-blue-200"
                        >
                          Mark seen
                        </button>
                      ))}
                  </div>
                  <div className="text-gray-300 break-words">{alert.message}</div>
                  <div className="text-gray-500">
                    {alert.resolvedAt
                      ? `Over since ${ago(alert.resolvedAt).toLowerCase()}`
                      : `Since ${new Date(alert.openedAt).toLocaleString()}`}
                  </div>
                </div>
              ))}
              <details className="pt-2">
                <summary className="cursor-pointer text-xs text-gray-300">Alert settings</summary>
                <div className="pt-2">
                  <AlertSettings />
                </div>
              </details>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
