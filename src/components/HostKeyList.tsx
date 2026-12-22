import { useEffect, useState } from 'react'
import { call, messageOf } from '../lib/api'

interface KnownHost {
  hostId: string
  type: string
  fingerprint: string
  addedAt: string
}

/** The servers whose identity has been accepted, and a way to take it back. */
export default function HostKeyList() {
  const [keys, setKeys] = useState<KnownHost[]>([])
  const [search, setSearch] = useState('')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    call<KnownHost[]>('host-keys:list').then(setKeys, (reason) => setError(messageOf(reason)))
  }, [])

  const forget = (hostId: string) =>
    call<KnownHost[]>('host-keys:forget', { hostId }).then(setKeys, (reason) =>
      setError(messageOf(reason))
    )

  const shown = keys.filter((key) => key.hostId.toLowerCase().includes(search.toLowerCase()))

  return (
    <div className="bg-gray-700 border border-gray-600 rounded-lg p-4">
      <h4 className="text-sm font-medium text-gray-300 mb-1">Trusted hosts</h4>
      <p className="text-xs text-gray-400 mb-3">
        You are asked once for each new server, then warned if its key changes. Servers in your
        ~/.ssh/known_hosts are trusted too, and are not listed here.
      </p>
      {error && <p className="text-xs text-red-300 mb-2">{error}</p>}
      {keys.length > 8 && (
        <input
          aria-label="Search trusted hosts"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search…"
          className="form-input mb-2"
        />
      )}
      <ul className="max-h-56 overflow-y-auto divide-y divide-gray-600">
        {shown.map((key) => (
          <li key={`${key.hostId} ${key.fingerprint}`} className="flex items-center gap-3 py-1.5">
            <div className="flex-1 min-w-0">
              <div className="text-xs text-gray-200 truncate">{key.hostId}</div>
              <div className="text-[11px] text-gray-400 font-mono truncate">
                {key.type} {key.fingerprint}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void forget(key.hostId)}
              className="text-xs text-gray-300 hover:text-white px-2 py-1 rounded hover:bg-gray-600"
            >
              Forget
            </button>
          </li>
        ))}
      </ul>
      {keys.length === 0 && !error && <p className="text-xs text-gray-400">None yet.</p>}
    </div>
  )
}
