import { useEffect, useState } from 'react'
import {
  XMarkIcon,
  LockClosedIcon,
  TrashIcon,
  ClipboardDocumentIcon,
} from '@heroicons/react/24/outline'
import { isValidSecretName, secretRef } from '@shared/secret-refs'
import PasswordCloudPanel from './PasswordCloudPanel'

interface PasswordEntry {
  name: string
  username?: string
  note?: string
  updatedAt: string
}

/**
 * The password manager: named secrets a connection or a button uses by
 * reference, `{{secret:NAME}}`.
 *
 * Values go into the operating system's keychain and never come back to this
 * window — there is no "show" button because there is no channel that returns
 * one. What this screen hands out is the *reference*, to paste into a
 * connection's password box or a button step (e.g. after a sudo prompt).
 */
export default function PasswordManager({ onClose }: { onClose: () => void }) {
  const [entries, setEntries] = useState<PasswordEntry[]>([])
  const [editing, setEditing] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [username, setUsername] = useState('')
  const [note, setNote] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = async () => {
    const response = await window.electronAPI.invoke<PasswordEntry[]>('passwords:list')
    if (response.success) setEntries(response.data ?? [])
    else setError(response.error ?? 'Could not load the password list')
  }

  useEffect(() => {
    void load()
  }, [])

  const reset = () => {
    setEditing(null)
    setName('')
    setUsername('')
    setNote('')
    setPassword('')
  }

  const edit = (entry: PasswordEntry) => {
    setEditing(entry.name)
    setName(entry.name)
    setUsername(entry.username ?? '')
    setNote(entry.note ?? '')
    setPassword('')
    setError(null)
  }

  const save = async () => {
    setError(null)
    const trimmed = name.trim()
    if (!isValidSecretName(trimmed)) {
      setError('Names use letters, digits, _ . and -, and start with a letter or _.')
      return
    }
    const response = await window.electronAPI.invoke('passwords:save', {
      name: trimmed,
      username: username || undefined,
      note: note || undefined,
      password: password || undefined,
    })
    if (!response.success) {
      setError(response.error ?? 'Could not save')
      return
    }
    setNotice(`Saved. Use ${secretRef(trimmed)} in a connection or a button.`)
    reset()
    await load()
  }

  const remove = async (entryName: string) => {
    if (!window.confirm(`Delete ${entryName}? Connections and buttons that use ${secretRef(entryName)} will stop with an error until it is added again.`)) return
    const response = await window.electronAPI.invoke('passwords:delete', { name: entryName })
    if (!response.success) setError(response.error ?? 'Could not delete')
    if (editing === entryName) reset()
    await load()
  }

  const copyRef = async (entryName: string) => {
    await navigator.clipboard.writeText(secretRef(entryName))
    setNotice(`Copied ${secretRef(entryName)}`)
  }

  const inputClass =
    'w-full px-2 py-1.5 rounded bg-gray-900 border border-gray-700 text-sm text-gray-100 focus:outline-none focus:border-blue-500'
  const labelClass = 'block text-xs text-gray-400 mb-1'

  return (
    <div className="fixed inset-0 z-[55] flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-2xl max-h-[88vh] flex flex-col rounded-lg bg-gray-800 border border-gray-700 shadow-xl">
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-700">
          <h2 className="flex items-center gap-2 text-sm font-medium text-gray-100">
            <LockClosedIcon className="w-4 h-4" />
            Password manager
          </h2>
          <button onClick={onClose} className="p-1 rounded hover:bg-gray-700 text-gray-400">
            <XMarkIcon className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-y-auto p-4 space-y-4">
          <PasswordCloudPanel onSynced={() => void load()} />

          <p className="text-xs text-gray-400">
            Stored in this computer&rsquo;s keychain. Put <span className="font-mono text-gray-200">{'{{secret:NAME}}'}</span> in
            a connection&rsquo;s password box or in a button step; the value is filled in only as it is sent, and the audit
            log records the reference, never the password.
          </p>

          {error && <p className="text-xs text-red-400">{error}</p>}
          {notice && <p className="text-xs text-green-400">{notice}</p>}

          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-gray-500">
                <th className="py-1">Name</th>
                <th className="py-1">Username</th>
                <th className="py-1">Note</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {entries.length === 0 && (
                <tr>
                  <td colSpan={4} className="py-2 text-xs text-gray-500">
                    No saved passwords yet.
                  </td>
                </tr>
              )}
              {entries.map((entry) => (
                <tr key={entry.name} className="border-t border-gray-700/60">
                  <td className="py-1.5 font-mono text-gray-100">
                    <button onClick={() => edit(entry)} className="hover:underline">
                      {entry.name}
                    </button>
                  </td>
                  <td className="py-1.5 text-gray-300">{entry.username ?? ''}</td>
                  <td className="py-1.5 text-gray-400 truncate max-w-[12rem]">{entry.note ?? ''}</td>
                  <td className="py-1.5 text-right whitespace-nowrap">
                    <button
                      onClick={() => void copyRef(entry.name)}
                      title={`Copy ${secretRef(entry.name)}`}
                      className="p-1 rounded hover:bg-gray-700 text-gray-400"
                    >
                      <ClipboardDocumentIcon className="w-4 h-4" />
                    </button>
                    <button
                      onClick={() => void remove(entry.name)}
                      title="Delete"
                      className="p-1 rounded hover:bg-gray-700 text-gray-400"
                    >
                      <TrashIcon className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="grid grid-cols-2 gap-3 border-t border-gray-700 pt-3">
            <div>
              <label className={labelClass}>Name</label>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                disabled={editing !== null}
                placeholder="SUDO_NKIRK"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Username (optional, for your reference)</label>
              <input value={username} onChange={(event) => setUsername(event.target.value)} className={inputClass} />
            </div>
            <div>
              <label className={labelClass}>
                Password {editing && <span className="text-gray-500">(blank keeps current)</span>}
              </label>
              <input
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Note</label>
              <input value={note} onChange={(event) => setNote(event.target.value)} className={inputClass} />
            </div>
          </div>

          <div className="flex justify-end gap-2">
            {editing && (
              <button onClick={reset} className="px-3 py-1.5 rounded text-sm text-gray-300 hover:bg-gray-700">
                Cancel
              </button>
            )}
            <button
              onClick={() => void save()}
              className="px-3 py-1.5 rounded text-sm bg-blue-600 hover:bg-blue-500 text-white"
            >
              {editing ? 'Update' : 'Add'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
