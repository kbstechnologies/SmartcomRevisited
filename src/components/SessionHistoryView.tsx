import { useEffect, useState } from 'react'
import { useStore } from '../store/useStore'
import { call, messageOf } from '../lib/api'
import { formatUptime } from '@shared/monitor'
import type { PastSession } from '@shared/session-history'

/** Past terminals, found by server or by what was in their logs. */
export default function SessionHistoryView({ onConnected }: { onConnected: () => void }) {
  const profiles = useStore((state) => state.profiles)
  const openSession = useStore((state) => state.openSession)
  const [query, setQuery] = useState('')
  const [inLogs, setInLogs] = useState(false)
  const [found, setFound] = useState<PastSession[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let current = true
    const timer = setTimeout(
      () =>
        call<PastSession[]>('session-history:search', { query, inLogs }).then(
          (result) => current && setFound(result),
          (reason) => current && setError(messageOf(reason))
        ),
      250
    )
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [query, inLogs])

  return (
    <div className="flex flex-col flex-1 min-h-0 p-4 gap-3 text-xs text-gray-200">
      <div className="flex items-center gap-4">
        <input
          autoFocus
          type="search"
          aria-label="Search sessions"
          placeholder={inLogs ? 'Text in the session logs' : 'Server, address or date'}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="flex-1 px-2 py-1.5 rounded bg-gray-900 border border-gray-600"
        />
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={inLogs} onChange={(e) => setInLogs(e.target.checked)} />
          Search what was on screen, in logged sessions
        </label>
      </div>
      {error && <p className="text-red-300">{error}</p>}
      <div className="flex-1 overflow-y-auto">
        <table className="w-full">
          <tbody>
            {(found ?? []).map((session) => (
              <tr key={session.id} className="border-t border-gray-700/60">
                <td className="py-1.5 pr-3 whitespace-nowrap text-gray-400">
                  {new Date(session.startedAt).toLocaleString()}
                </td>
                <td className="pr-3">
                  <div>{session.name}</div>
                  {session.match ? (
                    <div className="font-mono text-gray-400 break-all">{session.match}</div>
                  ) : (
                    <div className="text-gray-400">{session.address}</div>
                  )}
                </td>
                <td className="pr-3 text-gray-400 whitespace-nowrap">
                  {session.endedAt
                    ? (session.error ??
                      formatUptime(
                        (Date.parse(session.endedAt) - Date.parse(session.startedAt)) / 1000
                      ))
                    : 'Open now'}
                </td>
                <td className="text-right whitespace-nowrap space-x-3">
                  {session.logPath && (
                    <button
                      onClick={() => void call('app:open-path', { path: session.logPath })}
                      className="text-blue-300 hover:text-blue-200"
                    >
                      Open log
                    </button>
                  )}
                  {session.endedAt && profiles.some((p) => p.id === session.profileId) && (
                    <button
                      onClick={() =>
                        openSession(session.profileId!).then(onConnected, (reason) =>
                          setError(messageOf(reason))
                        )
                      }
                      className="text-blue-300 hover:text-blue-200"
                    >
                      Connect again
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {found?.length === 0 && <p className="py-8 text-center text-gray-400">Nothing found.</p>}
      </div>
    </div>
  )
}
