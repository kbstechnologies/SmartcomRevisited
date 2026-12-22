import { useEffect, useState } from 'react'
import { XMarkIcon } from '@heroicons/react/24/outline'
import { useStore } from '../store/useStore'
import { call, messageOf } from '../lib/api'
import { groupTree } from '../lib/groupTree'

interface Host {
  alias: string
  host: string
  user?: string
  port: number
  jumps: string[]
  ssm?: { instanceId: string }
  problem?: string
}

/** Picks hosts out of ~/.ssh/config and saves them as connections. */
export default function SshConfigImport({ onClose }: { onClose: (notice?: string) => void }) {
  const profiles = useStore((state) => state.profiles)
  const groups = useStore((state) => state.connectionGroups)
  const [hosts, setHosts] = useState<Host[] | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [groupId, setGroupId] = useState('')
  const [error, setError] = useState<string | null>(null)

  const saved = new Set(profiles.map((profile) => profile.name.toLowerCase()))
  const usable = (host: Host) => !host.problem && !saved.has(host.alias.toLowerCase())

  useEffect(() => {
    call<Host[]>('ssh-config:scan').then(setHosts, (reason) => setError(messageOf(reason)))
  }, [])

  const available = (hosts ?? []).filter(usable)
  const allChosen = available.length > 0 && available.every((host) => chosen.has(host.alias))

  const run = async () => {
    setError(null)
    try {
      const result = await call<{
        imported: string[]
        skipped: Array<{ alias: string; reason: string }>
      }>('ssh-config:import', { aliases: [...chosen], groupId: groupId || undefined })
      const left = result.skipped.map((item) => `${item.alias}: ${item.reason}`).join('; ')
      onClose(
        `Imported ${result.imported.length} from your SSH config${left ? `. Skipped ${left}` : ''}`
      )
    } catch (reason) {
      setError(messageOf(reason))
    }
  }

  return (
    <div className="fixed inset-0 z-[59] flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-lg max-h-[85vh] flex flex-col rounded-lg bg-gray-800 border border-gray-700 shadow-xl">
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-700">
          <h2 className="text-sm font-medium text-gray-100">Import from ~/.ssh/config</h2>
          <button
            onClick={() => onClose()}
            aria-label="Close"
            className="p-1 rounded hover:bg-gray-700 text-gray-400"
          >
            <XMarkIcon className="w-4 h-4" />
          </button>
        </div>

        {available.length > 0 && (
          <label className="flex items-center gap-2 px-4 py-2 text-xs text-gray-400 border-b border-gray-700">
            <input
              type="checkbox"
              checked={allChosen}
              onChange={() =>
                setChosen(new Set(allChosen ? [] : available.map((host) => host.alias)))
              }
            />
            Select all {available.length}
          </label>
        )}

        <div className="flex-1 overflow-y-auto">
          {hosts?.length === 0 && (
            <p className="px-4 py-8 text-center text-sm text-gray-500">
              There are no hosts in ~/.ssh/config on this computer.
            </p>
          )}
          {hosts?.map((host) => (
            <label
              key={host.alias}
              className="flex items-center gap-3 px-4 py-2 border-b border-gray-700/50 hover:bg-gray-700/50"
            >
              <input
                type="checkbox"
                disabled={!usable(host)}
                checked={chosen.has(host.alias)}
                onChange={() => {
                  const next = new Set(chosen)
                  if (!next.delete(host.alias)) next.add(host.alias)
                  setChosen(next)
                }}
              />
              <div className="min-w-0">
                <div className="text-sm text-gray-100 truncate">{host.alias}</div>
                <div className="text-xs text-gray-500">
                  {host.problem ??
                    (saved.has(host.alias.toLowerCase())
                      ? 'Already saved'
                      : `${host.user ? `${host.user}@` : ''}${host.host}:${host.port}${
                          host.jumps.length > 0
                            ? ` through ${host.jumps.join(', ')}`
                            : host.ssm
                              ? ' through Session Manager'
                              : ''
                        }`)}
                </div>
              </div>
            </label>
          ))}
        </div>

        {error && <p className="px-4 py-2 text-xs text-red-300">{error}</p>}
        <div className="flex items-center gap-2 px-4 py-3 border-t border-gray-700">
          <select
            aria-label="Group"
            value={groupId}
            onChange={(event) => setGroupId(event.target.value)}
            className="flex-1 px-2 py-1.5 rounded bg-gray-800 border border-gray-600 text-sm text-white"
          >
            <option value="">No group</option>
            {groupTree(groups).map(({ group, path }) => (
              <option key={group.id} value={group.id}>
                {path}
              </option>
            ))}
          </select>
          <button
            onClick={() => void run()}
            disabled={chosen.size === 0}
            className="px-3 py-1.5 text-sm rounded bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-40"
          >
            Import {chosen.size || ''}
          </button>
        </div>
      </div>
    </div>
  )
}
