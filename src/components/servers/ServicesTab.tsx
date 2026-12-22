import { useCallback, useEffect, useState } from 'react'
import { ArrowPathIcon } from '@heroicons/react/24/outline'
import { clsx } from 'clsx'
import { call, messageOf } from '../../lib/api'
import TextEditor from '../files/TextEditor'
import LogViewer from './LogViewer'
import type { Profile } from '@shared/types'
import type { ServiceAction, ServiceInfo, ServiceResult } from '@shared/services'

const button =
  'px-2 py-1 text-xs rounded border border-gray-600 text-gray-200 hover:bg-gray-700 disabled:opacity-40'
const LABEL: Record<ServiceInfo['state'], string> = {
  running: 'Running',
  stopped: 'Stopped',
  failed: 'Failed',
  changing: 'Changing',
  unknown: 'Unknown',
}

export default function ServicesTab({ profile }: { profile: Profile }) {
  const profileId = profile.id!
  const [services, setServices] = useState<ServiceInfo[] | null>(null)
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [view, setView] = useState<'log' | 'status' | 'config'>('log')
  const [described, setDescribed] = useState<{
    status: string
    config: string
    configPath?: string
  } | null>(null)
  const [asking, setAsking] = useState<{ unit: string; action: ServiceAction; why: string } | null>(null)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setServices(await call('services:list', { profileId }))
    } catch (reason) {
      setError(messageOf(reason))
    }
  }, [profileId])
  useEffect(() => void load(), [load])

  const describe = useCallback(
    async (unit: string) => {
      setDescribed(null)
      try {
        setDescribed(await call('services:describe', { profileId, unit }))
      } catch (reason) {
        setError(messageOf(reason))
      }
    },
    [profileId]
  )

  const control = async (unit: string, action: ServiceAction, secret?: string) => {
    setBusy(true)
    setError(null)
    setAsking(null)
    setPassword('')
    try {
      const result = await call<ServiceResult>('services:control', {
        profileId,
        unit,
        action,
        password: secret,
      })
      if (result.needsPassword) setAsking({ unit, action, why: result.output })
      else if (!result.ok) setError(result.output || `Could not ${action} ${unit}`)
      await load()
      if (selected === unit) void describe(unit)
    } catch (reason) {
      if (messageOf(reason) !== 'Cancelled') setError(messageOf(reason))
    } finally {
      setBusy(false)
    }
  }

  const needle = filter.trim().toLowerCase()
  const shown = (services ?? []).filter((service) =>
    `${service.name} ${service.description} ${service.state}`.toLowerCase().includes(needle)
  )
  const current = services?.find((service) => service.name === selected)

  return (
    <div className="flex gap-4 h-full min-h-0">
      <div className="w-72 shrink-0 flex flex-col min-h-0">
        <div className="flex gap-1 pb-2">
          <input
            type="search"
            aria-label="Find a service"
            placeholder="Find a service, or type failed"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            className="flex-1 min-w-0 px-2 py-1 text-xs rounded bg-gray-900 border border-gray-600 text-gray-200"
          />
          <button onClick={() => void load()} title="Refresh services" className={button}>
            <ArrowPathIcon className="w-3.5 h-3.5" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {!services && !error && <p className="text-xs text-gray-400">Reading services…</p>}
          {shown.map((service) => (
            <button
              key={service.name}
              onClick={() => {
                setSelected(service.name)
                void describe(service.name)
              }}
              title={service.description}
              className={clsx(
                'w-full flex items-center gap-2 px-2 py-1 rounded text-left text-xs',
                selected === service.name ? 'bg-gray-700' : 'hover:bg-gray-700/50'
              )}
            >
              <span className="flex-1 truncate text-gray-200">{service.name}</span>
              <span className={service.state === 'failed' ? 'text-red-300' : 'text-gray-400'}>
                {LABEL[service.state]}
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 min-w-0 flex flex-col min-h-0">
        {error && <p className="pb-2 text-xs text-red-300 whitespace-pre-wrap">{error}</p>}
        {current ? (
          <>
            <div className="flex flex-wrap items-center gap-2 pb-2">
              <span className="text-sm text-gray-100">{current.name}</span>
              <span className="text-xs text-gray-400">
                {LABEL[current.state]} ({current.detail})
                {current.startup && `, ${current.startup} at startup`}
              </span>
              <span className="flex-1" />
              {current.state === 'running' ? (
                <>
                  <button disabled={busy} onClick={() => void control(current.name, 'reload')} className={button}>
                    Reload
                  </button>
                  <button disabled={busy} onClick={() => void control(current.name, 'restart')} className={button}>
                    Restart
                  </button>
                  <button disabled={busy} onClick={() => void control(current.name, 'stop')} className={button}>
                    Stop
                  </button>
                </>
              ) : (
                <button disabled={busy} onClick={() => void control(current.name, 'start')} className={button}>
                  Start
                </button>
              )}
            </div>
            {asking && (
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  void control(asking.unit, asking.action, password)
                }}
                className="flex items-center gap-2 pb-2 text-xs text-gray-200"
              >
                <label htmlFor="sudo-password">{asking.why}</label>
                <input
                  id="sudo-password"
                  type="password"
                  autoFocus
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  className="px-2 py-1 rounded bg-gray-900 border border-gray-600"
                />
                <button className={button}>Continue</button>
                <button type="button" onClick={() => setAsking(null)} className={button}>
                  Cancel
                </button>
              </form>
            )}
            <div className="flex gap-1 pb-2">
              {(['log', 'status', 'config'] as const).map((name) => (
                <button
                  key={name}
                  onClick={() => setView(name)}
                  className={clsx(
                    'px-2 py-1 text-xs rounded',
                    view === name ? 'bg-gray-700 text-white' : 'text-gray-400 hover:text-gray-200'
                  )}
                >
                  {{ log: 'Log', status: 'Status', config: 'Configuration' }[name]}
                </button>
              ))}
              {view === 'config' && described?.configPath && (
                <button onClick={() => setEditing(described.configPath!)} className={button}>
                  Edit file
                </button>
              )}
            </div>
            <div className="flex-1 min-h-0">
              {view === 'log' ? (
                <LogViewer profileId={profileId} source={{ kind: 'service', unit: current.name }} />
              ) : (
                <pre className="h-full overflow-auto rounded bg-gray-950 border border-gray-700 p-2 font-mono text-[11px] text-gray-200 whitespace-pre-wrap">
                  {described ? described[view] || 'Nothing to show.' : 'Reading…'}
                </pre>
              )}
            </div>
          </>
        ) : (
          !error && <p className="text-xs text-gray-400">Choose a service to see its log and controls.</p>
        )}
      </div>
      {editing && (
        <TextEditor
          place={{ side: { kind: 'profile', profileId }, path: editing }}
          label={profile.name}
          production={profile.details.environment === 'production'}
          onClose={() => {
            setEditing(null)
            if (selected) void describe(selected)
          }}
        />
      )}
    </div>
  )
}
