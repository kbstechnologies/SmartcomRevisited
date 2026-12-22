import { useCallback, useEffect, useState } from 'react'
import { call, messageOf } from '../../lib/api'
import type { Tunnel, TunnelState } from '@shared/access'

const button =
  'px-2.5 py-1 text-xs rounded border border-gray-600 text-gray-200 hover:bg-gray-700 disabled:opacity-40'
const input = 'px-2 py-1 rounded bg-gray-900 border border-gray-600 text-xs text-gray-100'

/** Other ways to reach a server: VS Code, and ports carried to this computer. */
export default function AccessTab({ profileId }: { profileId: string }) {
  const [tunnels, setTunnels] = useState<TunnelState[]>([])
  const [adding, setAdding] = useState<Tunnel | null>(null)
  const [folder, setFolder] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(() => {
    call<TunnelState[]>('tunnels:list').then(
      (all) => setTunnels(all.filter((tunnel) => tunnel.profileId === profileId)),
      (reason) => setError(messageOf(reason))
    )
  }, [profileId])
  useEffect(() => {
    load()
    window.electronAPI.on('tunnels-changed', load)
    return () => window.electronAPI.off('tunnels-changed', load)
  }, [load])

  const attempt = async (work: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await work()
    } catch (reason) {
      if (messageOf(reason) !== 'Cancelled') setError(messageOf(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-6 text-xs text-gray-200">
      <section className="space-y-2">
        <h4 className="text-gray-300">VS Code</h4>
        <div className="flex gap-2">
          <input
            aria-label="Folder on the server"
            placeholder="Folder on the server, such as /var/www. Blank for none."
            value={folder}
            onChange={(event) => setFolder(event.target.value)}
            className={`${input} flex-1`}
          />
          <button
            disabled={busy}
            onClick={() =>
              void attempt(async () => {
                const opened = await call<{ alias: string; extension: boolean }>(
                  'vscode:open-remote',
                  { profileId, folder: folder.trim() || undefined }
                )
                setNotice(
                  opened.extension
                    ? `VS Code is connecting to ${opened.alias}. It asks for a password itself if one is needed.`
                    : 'VS Code needs its Remote - SSH extension for this. Install it there, then open the server again.'
                )
              })
            }
            className={button}
          >
            Open in VS Code
          </button>
        </div>
      </section>

      <section className="space-y-2">
        <h4 className="text-gray-300">Tunnels</h4>
        <p className="text-gray-400">
          A port on this computer that leads to an address the server can reach, such as a database.
        </p>
        {tunnels.map((tunnel) => (
          <div key={tunnel.id} className="rounded border border-gray-700 px-3 py-2">
            <div className="flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <div className="text-gray-100">{tunnel.name}</div>
                <div className="font-mono text-gray-400 truncate">
                  localhost:{tunnel.localPort} → {tunnel.remoteHost}:{tunnel.remotePort}
                </div>
              </div>
              <span className={tunnel.open ? 'text-green-300' : 'text-gray-400'}>
                {tunnel.open ? `Open, ${tunnel.connections} in use` : 'Closed'}
              </span>
              <button
                disabled={busy}
                onClick={() =>
                  void attempt(() =>
                    call(tunnel.open ? 'tunnels:close' : 'tunnels:open', { id: tunnel.id })
                  )
                }
                className={button}
              >
                {tunnel.open ? 'Close' : 'Open'}
              </button>
              <button
                disabled={busy || tunnel.open}
                onClick={() => void attempt(() => call('tunnels:delete', { id: tunnel.id }))}
                className={button}
              >
                Remove
              </button>
            </div>
            {tunnel.error && <p className="pt-1 text-red-300">{tunnel.error}</p>}
          </div>
        ))}
        {adding ? (
          <div className="flex flex-wrap items-center gap-2">
            <input
              autoFocus
              aria-label="Tunnel name"
              placeholder="Name"
              value={adding.name}
              onChange={(event) => setAdding({ ...adding, name: event.target.value })}
              className={`${input} w-32`}
            />
            <input
              type="number"
              aria-label="Port here"
              placeholder="Port here"
              value={adding.localPort || ''}
              onChange={(event) => setAdding({ ...adding, localPort: Number(event.target.value) })}
              className={`${input} w-24`}
            />
            →
            <input
              aria-label="Address from the server"
              value={adding.remoteHost}
              onChange={(event) => setAdding({ ...adding, remoteHost: event.target.value })}
              className={`${input} w-40`}
            />
            <input
              type="number"
              aria-label="Port there"
              placeholder="Port there"
              value={adding.remotePort || ''}
              onChange={(event) => setAdding({ ...adding, remotePort: Number(event.target.value) })}
              className={`${input} w-24`}
            />
            <button
              disabled={busy || !adding.name.trim() || !adding.localPort || !adding.remotePort}
              onClick={() =>
                void attempt(async () => {
                  await call('tunnels:save', adding)
                  setAdding(null)
                })
              }
              className="px-2.5 py-1 rounded bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-40"
            >
              Save tunnel
            </button>
            <button onClick={() => setAdding(null)} className={button}>
              Cancel
            </button>
          </div>
        ) : (
          <button
            onClick={() =>
              setAdding({ name: '', profileId, localPort: 0, remoteHost: '127.0.0.1', remotePort: 0 })
            }
            className={button}
          >
            Add a tunnel
          </button>
        )}
      </section>
      {notice && <p className="text-gray-300">{notice}</p>}
      {error && <p className="text-red-300">{error}</p>}
    </div>
  )
}
