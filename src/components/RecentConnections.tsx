import { useEffect, useRef, useState } from 'react'
import { clsx } from 'clsx'
import { BoltIcon, ClockIcon, ServerIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { useStore } from '../store/useStore'
import {
  needsSecret,
  recentKey,
  recentLabel,
  relativeTime,
  type RecentConnection,
} from '@shared/recent-connections'

/**
 * Recent connections, saved and quick, one click to open again.
 *
 * Two places show it: a **Recent** menu in the session toolbar, and the list
 * on the empty screen. No password is kept: a quick host that signed in with
 * one opens Quick Connect filled in, waiting only for the password.
 */
function useOpenRecent() {
  const profiles = useStore((state) => state.profiles)
  const openSession = useStore((state) => state.openSession)
  const openQuickSession = useStore((state) => state.openQuickSession)
  const setQuickConnectPrefill = useStore((state) => state.setQuickConnectPrefill)
  const setActiveDialog = useStore((state) => state.setActiveDialog)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const liveName = (entry: RecentConnection) =>
    entry.kind === 'saved' ? profiles.find((profile) => profile.id === entry.profileId)?.name : undefined

  /** A saved entry whose connection has since been deleted cannot be opened. */
  const missing = (entry: RecentConnection) =>
    entry.kind === 'saved' && profiles.length > 0 && !profiles.some((profile) => profile.id === entry.profileId)

  const open = async (entry: RecentConnection): Promise<boolean> => {
    setError(null)
    if (entry.kind === 'quick' && needsSecret(entry)) {
      setQuickConnectPrefill({
        host: entry.host,
        port: entry.port,
        username: entry.username,
        authMethod: entry.authMethod,
        keyId: entry.keyId,
        keyPath: entry.keyPath,
      })
      setActiveDialog('quick-connect')
      return true
    }
    const key = recentKey(entry)
    setBusy(key)
    try {
      if (entry.kind === 'saved') {
        await openSession(entry.profileId)
      } else {
        await openQuickSession({
          host: entry.host,
          port: entry.port,
          username: entry.username,
          authMethod: entry.authMethod,
          keyId: entry.keyId,
        })
      }
      return true
    } catch (openError) {
      setError(`${recentLabel(entry, liveName(entry))}: ${openError instanceof Error ? openError.message : 'could not connect'}`)
      return false
    } finally {
      setBusy(null)
    }
  }

  return { open, error, setError, busy, liveName, missing }
}

function RecentRow({
  entry,
  label,
  missing,
  busy,
  onOpen,
  onForget,
}: {
  entry: RecentConnection
  label: string
  missing: boolean
  busy: boolean
  onOpen: () => void
  onForget: () => void
}) {
  const Icon = entry.kind === 'quick' ? BoltIcon : ServerIcon
  const detail =
    entry.kind === 'quick'
      ? needsSecret(entry)
        ? 'quick · asks for the password'
        : `quick · ${entry.authMethod === 'agent' ? 'SSH agent' : 'managed key'}`
      : missing
        ? 'connection deleted'
        : 'saved'
  return (
    <div className="group flex items-center gap-2 px-2 py-1 rounded hover:bg-gray-700">
      <button
        type="button"
        onClick={onOpen}
        disabled={missing || busy}
        title={missing ? 'This connection no longer exists' : `Open ${label}`}
        className="flex flex-1 min-w-0 items-center gap-2 text-left disabled:opacity-50"
      >
        <Icon className={clsx('w-4 h-4 shrink-0', entry.kind === 'quick' ? 'text-yellow-400' : 'text-blue-400')} />
        <span className="flex-1 min-w-0">
          <span className="block truncate text-sm text-gray-100">{busy ? `${label} — connecting…` : label}</span>
          <span className="block truncate text-xs text-gray-500">
            {detail}
            {entry.at ? ` · ${relativeTime(entry.at)}` : ''}
          </span>
        </span>
      </button>
      <button
        type="button"
        onClick={onForget}
        title="Remove from recent"
        className="p-0.5 rounded text-gray-500 opacity-0 group-hover:opacity-100 hover:text-gray-200 hover:bg-gray-600"
      >
        <XMarkIcon className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}

function RecentList({ onOpened }: { onOpened?: () => void }) {
  const recent = useStore((state) => state.recentConnections)
  const forget = useStore((state) => state.forgetRecentConnection)
  const clear = useStore((state) => state.clearRecentConnections)
  const { open, error, busy, liveName, missing } = useOpenRecent()

  if (recent.length === 0) {
    return <p className="px-2 py-2 text-xs text-gray-500">No recent connections yet.</p>
  }

  return (
    <div>
      <div className="max-h-80 overflow-y-auto">
        {recent.map((entry) => {
          const key = recentKey(entry)
          return (
            <RecentRow
              key={key}
              entry={entry}
              label={recentLabel(entry, liveName(entry))}
              missing={missing(entry)}
              busy={busy === key}
              onOpen={() => {
                void open(entry).then((ok) => ok && onOpened?.())
              }}
              onForget={() => forget(key)}
            />
          )
        })}
      </div>
      {error && <p className="px-2 pt-1 text-xs text-red-400">{error}</p>}
      <div className="flex justify-end px-2 pt-1">
        <button type="button" onClick={clear} className="text-xs text-gray-500 hover:text-gray-300">
          Clear list
        </button>
      </div>
    </div>
  )
}

/** The toolbar's **Recent** button and its drop-down. */
export function RecentConnectionsMenu() {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const count = useStore((state) => state.recentConnections.length)

  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', escape)
    }
  }, [open])

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        title="Recent connections — saved and quick, one click to reopen"
        aria-expanded={open}
        className={clsx(
          'flex items-center gap-1 px-2 py-1 text-xs rounded border border-gray-600',
          open ? 'bg-gray-600 text-white' : 'bg-gray-700 text-gray-200 hover:bg-gray-600'
        )}
      >
        <ClockIcon className="w-3.5 h-3.5" />
        <span className="hidden sm:inline">Recent</span>
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-1 z-40 w-72 rounded-lg border border-gray-700 bg-gray-800 p-1 shadow-xl">
          <div className="px-2 py-1 text-xs font-medium text-gray-400">
            Recent connections{count ? ` (${count})` : ''}
          </div>
          <RecentList onOpened={() => setOpen(false)} />
        </div>
      )}
    </div>
  )
}

/** The list on the empty screen, under New connection / Quick Connect. */
export function RecentConnectionsPanel() {
  const count = useStore((state) => state.recentConnections.length)
  if (count === 0) return null
  return (
    <div className="mt-6 w-80 mx-auto text-left rounded-lg border border-gray-700 bg-gray-800 p-1">
      <div className="flex items-center gap-1 px-2 py-1 text-xs font-medium text-gray-400">
        <ClockIcon className="w-3.5 h-3.5" />
        Recent connections
      </div>
      <RecentList />
    </div>
  )
}
