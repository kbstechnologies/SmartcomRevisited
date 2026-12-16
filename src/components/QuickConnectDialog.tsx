import { useEffect, useRef, useState } from 'react'
import { BoltIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { useStore } from '../store/useStore'
import { VAULT_SERVICE } from '@shared/constants'
import { formatQuickTarget, parseQuickTarget, QuickConnectSchema } from '@shared/quick-connect'
import { recentKey, type RecentQuick } from '@shared/recent-connections'

interface QuickConnectDialogProps {
  onClose: () => void
}

/**
 * Quick Connect: open a one-off SSH session without creating a connection.
 * Nothing is saved unless "Save as connection" is ticked, and the password is
 * only ever held for the connect itself.
 */
export default function QuickConnectDialog({ onClose }: QuickConnectDialogProps) {
  const sshKeys = useStore((state) => state.sshKeys)
  const loadSshKeys = useStore((state) => state.loadSshKeys)
  const groups = useStore((state) => state.connectionGroups)
  const openQuickSession = useStore((state) => state.openQuickSession)
  const openSession = useStore((state) => state.openSession)
  const saveProfile = useStore((state) => state.saveProfile)
  const setSecret = useStore((state) => state.setSecret)
  const recentConnections = useStore((state) => state.recentConnections)
  const forgetRecentConnection = useStore((state) => state.forgetRecentConnection)
  // Read once: a Recent entry that needs a password opens this dialog filled in.
  const [prefill] = useState(() => useStore.getState().quickConnectPrefill)
  const setQuickConnectPrefill = useStore((state) => state.setQuickConnectPrefill)

  const [host, setHost] = useState(prefill?.host ?? '')
  const [port, setPort] = useState(prefill?.port ?? 22)
  const [username, setUsername] = useState(prefill?.username ?? '')
  const [authMethod, setAuthMethod] = useState<'password' | 'key' | 'agent'>(prefill?.authMethod ?? 'password')
  const [secret, setSecretValue] = useState('')
  const [keyId, setKeyId] = useState(prefill?.keyId ?? '')
  const [keyPath, setKeyPath] = useState(prefill?.keyPath ?? '')
  const [saveAs, setSaveAs] = useState(false)
  const [name, setName] = useState('')
  const [groupId, setGroupId] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [connecting, setConnecting] = useState(false)
  const hostRef = useRef<HTMLInputElement>(null)
  const secretRef = useRef<HTMLInputElement>(null)

  /** Quick targets only; saved connections have their own list in the main window. */
  const recent = recentConnections.filter((entry): entry is RecentQuick => entry.kind === 'quick').slice(0, 10)

  useEffect(() => {
    void loadSshKeys()
    setQuickConnectPrefill(null)
    // Filled in from Recent: everything but the secret is there, so start on it.
    if (prefill && secretRef.current) secretRef.current.focus()
    else hostRef.current?.focus()
  }, [loadSshKeys, prefill, setQuickConnectPrefill])

  /** A recent chip fills every field it knows, auth included. */
  const applyRecent = (entry: RecentQuick) => {
    setHost(entry.host)
    setPort(entry.port)
    setUsername(entry.username)
    setAuthMethod(entry.authMethod)
    setKeyId(entry.keyId ?? '')
    setKeyPath(entry.keyPath ?? '')
  }

  /** Typing `user@host:port` in the host box fills the other fields. */
  const applyTarget = (text: string) => {
    const target = parseQuickTarget(text)
    if (!target) {
      setHost(text)
      return
    }
    setHost(target.host)
    if (target.port) setPort(target.port)
    if (target.username) setUsername(target.username)
  }

  const connect = async () => {
    setError(null)
    const spec = {
      host,
      port,
      username,
      authMethod,
      keyId: authMethod === 'key' && keyId ? keyId : undefined,
      keyPath: authMethod === 'key' && !keyId && keyPath.trim() ? keyPath.trim() : undefined,
      secret: authMethod !== 'agent' && secret ? secret : undefined,
    }
    const checked = QuickConnectSchema.safeParse(spec)
    if (!checked.success) {
      setError(checked.error.issues[0]?.message ?? 'Check the fields')
      return
    }

    setConnecting(true)
    try {
      if (saveAs) {
        // Saved exactly as the connection form saves: the profile to the
        // database, the secret to the OS keychain — then opened like any host.
        const { secret: typed, ...fields } = checked.data
        const saved = await saveProfile({
          ...fields,
          name: name.trim() || formatQuickTarget(fields),
          groupId: groupId || undefined,
          transport: 'ssh',
        } as Parameters<typeof saveProfile>[0])
        if (typed) {
          const suffix = authMethod === 'password' ? 'password' : 'passphrase'
          await setSecret(VAULT_SERVICE, `${saved.id}:${suffix}`, typed)
        }
        await openSession(saved.id!)
      } else {
        await openQuickSession(spec)
      }
      // The store adds this host to Recent connections (no secret) once it opens.
      setSecretValue('')
      onClose()
    } catch (connectError) {
      setError(connectError instanceof Error ? connectError.message : 'Could not connect')
    } finally {
      setConnecting(false)
    }
  }

  const inputClass =
    'w-full px-2 py-1.5 rounded bg-gray-800 border border-gray-600 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-blue-500'
  const labelClass = 'block text-xs font-medium text-gray-300 mb-1'

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <form
        className="w-full max-w-md rounded-lg bg-gray-800 border border-gray-700 shadow-xl"
        onSubmit={(event) => {
          event.preventDefault()
          void connect()
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onClose()
        }}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-700">
          <h2 className="flex items-center gap-2 text-sm font-medium text-gray-100">
            <BoltIcon className="w-4 h-4 text-yellow-400" />
            Quick Connect
          </h2>
          <button type="button" onClick={onClose} className="p-1 rounded hover:bg-gray-700 text-gray-400">
            <XMarkIcon className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3">
          <div className="grid grid-cols-[1fr_6rem] gap-2">
            <div>
              <label className={labelClass}>Host (or user@host:port)</label>
              <input
                ref={hostRef}
                value={host}
                onChange={(event) => setHost(event.target.value)}
                onBlur={(event) => applyTarget(event.target.value)}
                onPaste={(event) => {
                  const text = event.clipboardData.getData('text')
                  if (parseQuickTarget(text)) {
                    event.preventDefault()
                    applyTarget(text)
                  }
                }}
                placeholder="admin@10.0.0.5:22"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Port</label>
              <input
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(event) => setPort(Number(event.target.value) || 22)}
                className={inputClass}
              />
            </div>
          </div>

          <div>
            <label className={labelClass}>Username</label>
            <input value={username} onChange={(event) => setUsername(event.target.value)} className={inputClass} />
          </div>

          <div>
            <label className={labelClass}>Authentication</label>
            <select
              value={authMethod}
              onChange={(event) => setAuthMethod(event.target.value as typeof authMethod)}
              className={inputClass}
            >
              <option value="password">Password</option>
              <option value="key">Key</option>
              <option value="agent">SSH agent</option>
            </select>
          </div>

          {authMethod === 'key' && (
            <>
              <div>
                <label className={labelClass}>Managed key</label>
                <select value={keyId} onChange={(event) => setKeyId(event.target.value)} className={inputClass}>
                  <option value="">— use a key file instead —</option>
                  {sshKeys.map((key) => (
                    <option key={key.id} value={key.id}>
                      {key.name} ({key.type}
                      {key.bits ? ` ${key.bits}` : ''})
                    </option>
                  ))}
                </select>
              </div>
              {!keyId && (
                <div>
                  <label className={labelClass}>Private key file</label>
                  <input
                    value={keyPath}
                    onChange={(event) => setKeyPath(event.target.value)}
                    placeholder="C:\\Users\\me\\.ssh\\id_ed25519"
                    className={inputClass}
                  />
                </div>
              )}
            </>
          )}

          {(authMethod === 'password' || (authMethod === 'key' && !keyId)) && (
            <div>
              <label className={labelClass}>{authMethod === 'password' ? 'Password' : 'Key passphrase'}</label>
              <input
                ref={secretRef}
                type="password"
                value={secret}
                onChange={(event) => setSecretValue(event.target.value)}
                autoComplete="off"
                className={inputClass}
              />
              <p className="mt-1 text-xs text-gray-500">
                Used for this connection only and not saved. {'{{secret:NAME}}'} uses a password-manager entry.
              </p>
            </div>
          )}

          <label className="flex items-center gap-2 text-xs text-gray-300">
            <input type="checkbox" checked={saveAs} onChange={(event) => setSaveAs(event.target.checked)} />
            Save as connection
          </label>
          {saveAs && (
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className={labelClass}>Name</label>
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={host || 'host'}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>Group</label>
                <select value={groupId} onChange={(event) => setGroupId(event.target.value)} className={inputClass}>
                  <option value="">— none —</option>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {recent.length > 0 && (
            <div>
              <div className="flex items-center justify-between">
                <span className={labelClass}>Recent</span>
                <button
                  type="button"
                  onClick={() => recent.forEach((entry) => forgetRecentConnection(recentKey(entry)))}
                  className="text-xs text-gray-500 hover:text-gray-300"
                >
                  Clear
                </button>
              </div>
              <div className="flex flex-wrap gap-1">
                {recent.map((entry) => (
                  <button
                    key={recentKey(entry)}
                    type="button"
                    onClick={() => applyRecent(entry)}
                    title={`${formatQuickTarget(entry)} — ${entry.authMethod}`}
                    className="px-2 py-0.5 text-xs rounded bg-gray-700 border border-gray-600 text-gray-200 hover:bg-gray-600"
                  >
                    {formatQuickTarget(entry)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {error && <p className="text-xs text-red-400">{error}</p>}
        </div>

        <div className="flex justify-end gap-2 px-4 py-3 border-t border-gray-700">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-xs rounded bg-gray-700 border border-gray-600 text-gray-200 hover:bg-gray-600"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={connecting}
            className="px-3 py-1.5 text-xs rounded bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-50"
          >
            {connecting ? 'Connecting…' : 'Connect'}
          </button>
        </div>
      </form>
    </div>
  )
}
