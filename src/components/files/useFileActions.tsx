import { useState, type MouseEvent, type ReactNode } from 'react'
import { useStore } from '../../store/useStore'
import { call, messageOf } from '../../lib/api'
import ContextMenu from '../ContextMenu'
import PermissionsDialog from './PermissionsDialog'
import TextEditor from './TextEditor'
import type { SftpEntry } from '@shared/sftp'
import type { Session } from '@shared/types'
import type { Place, SideRef } from '@shared/files'

type Ask =
  | { kind: 'folder' | 'file' }
  | { kind: 'rename'; name: string }
  | { kind: 'move' | 'copy'; names: string[] }
  | { kind: 'chmod'; entries: SftpEntry[] }
  | { kind: 'edit'; path: string }
  | { kind: 'search' }

const inputClass =
  'w-full px-2 py-1.5 rounded bg-gray-900 border border-gray-600 text-sm text-white focus:outline-none focus:ring-1 focus:ring-blue-500'
const secondary = 'px-3 py-1.5 text-xs rounded border border-gray-600 text-gray-200 hover:bg-gray-700'
const primary =
  'px-3 py-1.5 text-xs rounded bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-40'

function Dialog({
  title,
  onSubmit,
  onCancel,
  action,
  disabled,
  children,
}: {
  title: string
  onSubmit: () => void
  onCancel: () => void
  action: string
  disabled?: boolean
  children: ReactNode
}) {
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4">
      <form
        onSubmit={(event) => {
          event.preventDefault()
          onSubmit()
        }}
        onKeyDown={(event) => event.key === 'Escape' && onCancel()}
        className="w-full max-w-md rounded-lg bg-gray-800 border border-gray-700 shadow-xl p-4 space-y-3"
      >
        <h2 className="text-sm font-medium text-gray-100">{title}</h2>
        {children}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onCancel} className={secondary}>
            Cancel
          </button>
          <button disabled={disabled} className={primary}>
            {action}
          </button>
        </div>
      </form>
    </div>
  )
}

/** One name or path. */
function NameDialog({
  title,
  label,
  initial,
  action,
  onSubmit,
  onCancel,
}: {
  title: string
  label: string
  initial: string
  action: string
  onSubmit: (value: string) => void
  onCancel: () => void
}) {
  const [value, setValue] = useState(initial)
  return (
    <Dialog
      title={title}
      action={action}
      disabled={!value.trim() || value === initial}
      onSubmit={() => onSubmit(value.trim())}
      onCancel={onCancel}
    >
      <input
        autoFocus
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        className={`${inputClass} font-mono`}
      />
    </Dialog>
  )
}

/** Copies to a folder here or on another server, asking about files in the way. */
function CopyDialog({
  from,
  names,
  here,
  serverName,
  onDone,
  onCancel,
}: {
  from: { side: SideRef; paths: string[] }
  names: string[]
  here: string
  serverName: string
  onDone: (note: string) => void
  onCancel: () => void
}) {
  const servers = useStore((state) => state.profiles).filter((p) => p.transport === 'ssh')
  const [target, setTarget] = useState('')
  const [folder, setFolder] = useState(here)
  const [rename, setRename] = useState('')
  const [conflicts, setConflicts] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const start = async (onConflict?: 'overwrite' | 'skip') => {
    setBusy(true)
    setError(null)
    try {
      const side: SideRef = target ? { kind: 'profile', profileId: target } : from.side
      const result = await call<{ conflicts: string[]; skipped: string[] }>('files:copy', {
        from,
        to: { side, path: folder.trim() },
        onConflict,
        rename: names.length === 1 && rename.trim() ? rename.trim() : undefined,
      })
      if (result.conflicts.length > 0) setConflicts(result.conflicts)
      else
        onDone(
          result.skipped.length > 0
            ? `Copying. ${result.skipped.length} links or special files are left out.`
            : 'Copying'
        )
    } catch (reason) {
      setError(messageOf(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      title={`Copy ${names.length === 1 ? names[0] : `${names.length} items`}`}
      action={busy ? 'Checking…' : 'Copy'}
      disabled={busy || !folder.trim() || conflicts.length > 0}
      onSubmit={() => void start()}
      onCancel={onCancel}
    >
      <select
        aria-label="Copy to server"
        value={target}
        onChange={(event) => {
          setTarget(event.target.value)
          setConflicts([])
        }}
        className={inputClass}
      >
        <option value="">{serverName} (this server)</option>
        {servers.map((profile) => (
          <option key={profile.id} value={profile.id}>
            {profile.name}
          </option>
        ))}
      </select>
      <input
        autoFocus
        aria-label="Into folder"
        value={folder}
        onChange={(event) => {
          setFolder(event.target.value)
          setConflicts([])
        }}
        className={`${inputClass} font-mono`}
      />
      {names.length === 1 && (
        <input
          aria-label="New name"
          placeholder="New name (optional)"
          value={rename}
          onChange={(event) => {
            setRename(event.target.value)
            setConflicts([])
          }}
          className={`${inputClass} font-mono`}
        />
      )}
      {error && <p className="text-xs text-red-300">{error}</p>}
      {conflicts.length > 0 && (
        <div className="text-xs text-amber-200 space-y-2">
          <p>
            {conflicts.length} already there: {conflicts.slice(0, 3).join(', ')}
            {conflicts.length > 3 && '…'}
          </p>
          <div className="flex gap-2">
            <button type="button" onClick={() => void start('overwrite')} className={secondary}>
              Replace them
            </button>
            <button type="button" onClick={() => void start('skip')} className={secondary}>
              Keep them and copy the rest
            </button>
          </div>
        </div>
      )}
    </Dialog>
  )
}

function SearchDialog({
  place,
  onOpen,
  onCancel,
}: {
  place: Place
  onOpen: (path: string) => void
  onCancel: () => void
}) {
  const [name, setName] = useState('')
  const [content, setContent] = useState('')
  const [result, setResult] = useState<{ paths: string[]; incomplete: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const search = async () => {
    setBusy(true)
    setError(null)
    try {
      setResult(await call('files:search', { place, name, content: content || undefined }))
    } catch (reason) {
      setError(messageOf(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      title={`Search in ${place.path}`}
      action={busy ? 'Searching…' : 'Search'}
      disabled={busy || (!name.trim() && !content)}
      onSubmit={() => void search()}
      onCancel={onCancel}
    >
      <input
        autoFocus
        aria-label="File name"
        placeholder="File name, * allowed"
        value={name}
        onChange={(event) => setName(event.target.value)}
        className={inputClass}
      />
      <input
        aria-label="Containing"
        placeholder="Containing this text (optional)"
        value={content}
        onChange={(event) => setContent(event.target.value)}
        className={inputClass}
      />
      {error && <p className="text-xs text-red-300">{error}</p>}
      {result && (
        <div className="max-h-64 overflow-y-auto text-xs">
          {result.paths.length === 0 && <p className="text-gray-400">Nothing found.</p>}
          {result.paths.map((path) => (
            <button
              type="button"
              key={path}
              onClick={() => onOpen(path)}
              className="block w-full text-left font-mono truncate px-1 py-0.5 rounded text-gray-200 hover:bg-gray-700"
            >
              {path}
            </button>
          ))}
          {result.incomplete && (
            <p className="pt-1 text-amber-200">There are more. Narrow the search to see them.</p>
          )}
        </div>
      )}
    </Dialog>
  )
}

/** Everything the file browser can do to files besides moving them to and from here. */
export function useFileActions({
  session,
  path,
  reload,
  onProblem,
  onNote,
}: {
  session: Session
  path: string
  reload: (path: string) => void
  onProblem: (message: string) => void
  onNote: (message: string) => void
}) {
  const profile = useStore((state) => state.profiles.find((p) => p.id === session.profileId))
  const openSync = useStore((state) => state.openSync)
  const detached = useStore((state) => state.isDetachedWindow)
  const [ask, setAsk] = useState<Ask | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; entries: SftpEntry[] } | null>(null)

  const side: SideRef = { kind: 'session', sessionId: session.id }
  const full = (name: string) => (path.endsWith('/') ? path + name : `${path}/${name}`)
  const parent = (item: string) => item.slice(0, item.lastIndexOf('/')) || '/'

  /** Runs a change, shows what went wrong, and rereads the folder either way. */
  const attempt = async (work: () => Promise<unknown>, again = true) => {
    setAsk(null)
    onProblem('')
    try {
      await work()
    } catch (reason) {
      const message = messageOf(reason)
      if (message !== 'Cancelled') onProblem(message)
      return
    }
    if (again) reload(path)
  }

  const items: Array<{ label: string; run: () => void; danger?: boolean } | null> = []
  if (menu) {
    const { entries } = menu
    const names = entries.map((entry) => entry.name)
    const only = entries.length === 1 ? entries[0] : null
    if (only && !only.isDirectory) {
      items.push(
        { label: 'Edit', run: () => setAsk({ kind: 'edit', path: full(only.name) }) },
        {
          label: 'Edit in VS Code',
          run: () =>
            void attempt(
              () => call('files:edit-in-vscode', { side, path: full(only.name) }),
              false
            ),
        },
        null
      )
    }
    if (entries.length > 0) {
      if (only) items.push({ label: 'Rename', run: () => setAsk({ kind: 'rename', name: only.name }) })
      items.push(
        { label: 'Move to…', run: () => setAsk({ kind: 'move', names }) },
        { label: 'Copy to…', run: () => setAsk({ kind: 'copy', names }) },
        { label: 'Permissions…', run: () => setAsk({ kind: 'chmod', entries }) },
        {
          label: 'Delete…',
          danger: true,
          run: () =>
            void attempt(() => call('files:delete', { side, paths: names.map(full) }), false),
        },
        null
      )
    }
    items.push(
      { label: 'New folder', run: () => setAsk({ kind: 'folder' }) },
      { label: 'New file', run: () => setAsk({ kind: 'file' }) },
      { label: 'Search here…', run: () => setAsk({ kind: 'search' }) }
    )
    // The comparison opens in the main window, over everything else.
    const profileId = profile?.id
    if (profileId && !detached) {
      items.push({
        label: 'Open folder in VS Code',
        run: () =>
          void attempt(
            () =>
              call('vscode:open-remote', {
                profileId,
                folder: only?.isDirectory ? full(only.name) : path,
              }),
            false
          ),
      })
      items.push({
        label: 'Compare or sync folder…',
        run: () =>
          openSync({
            side: { kind: 'profile', profileId },
            path: only?.isDirectory ? full(only.name) : path,
          }),
      })
    }
  }

  const cancel = () => setAsk(null)
  const elements = (
    <>
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} className="w-52">
          {items.map((item, index) =>
            item ? (
              <button
                key={item.label}
                onClick={() => {
                  setMenu(null)
                  item.run()
                }}
                className={`block w-full text-left px-3 py-1 text-xs hover:bg-gray-700 ${item.danger ? 'text-red-300' : 'text-gray-200'}`}
              >
                {item.label}
              </button>
            ) : (
              <div key={index} className="my-1 border-t border-gray-700" />
            )
          )}
        </ContextMenu>
      )}
      {(ask?.kind === 'folder' || ask?.kind === 'file') && (
        <NameDialog
          title={ask.kind === 'folder' ? 'New folder' : 'New file'}
          label="Name"
          initial=""
          action="Create"
          onCancel={cancel}
          onSubmit={(name) =>
            void attempt(() =>
              call(ask.kind === 'folder' ? 'files:make-folder' : 'files:make-file', {
                side,
                path: full(name),
              })
            )
          }
        />
      )}
      {ask?.kind === 'rename' && (
        <NameDialog
          title={`Rename ${ask.name}`}
          label="New name"
          initial={ask.name}
          action="Rename"
          onCancel={cancel}
          onSubmit={(name) =>
            void attempt(() =>
              name.includes('/')
                ? Promise.reject(new Error('A name cannot contain slashes. Use Move instead.'))
                : call('files:move', { side, from: full(ask.name), to: full(name) })
            )
          }
        />
      )}
      {ask?.kind === 'move' && (
        <NameDialog
          title={`Move ${ask.names.length === 1 ? ask.names[0] : `${ask.names.length} items`}`}
          label="Into folder"
          initial={path}
          action="Move"
          onCancel={cancel}
          onSubmit={(folder) =>
            void attempt(async () => {
              const base = folder.replace(/\/+$/, '')
              for (const name of ask.names) {
                await call('files:move', { side, from: full(name), to: `${base}/${name}` })
              }
            })
          }
        />
      )}
      {ask?.kind === 'copy' && (
        <CopyDialog
          from={{ side, paths: ask.names.map(full) }}
          names={ask.names}
          here={path}
          serverName={session.profileName}
          onCancel={cancel}
          onDone={(note) => {
            setAsk(null)
            onNote(note)
          }}
        />
      )}
      {ask?.kind === 'chmod' && (
        <PermissionsDialog
          names={ask.entries.map((entry) => entry.name)}
          initial={ask.entries[0].mode ?? 0o644}
          hasFolder={ask.entries.some((entry) => entry.isDirectory)}
          onCancel={cancel}
          onApply={(mode, recursive) =>
            void attempt(() =>
              call('files:chmod', {
                side,
                paths: ask.entries.map((entry) => full(entry.name)),
                mode,
                recursive,
              })
            )
          }
        />
      )}
      {ask?.kind === 'search' && (
        <SearchDialog
          place={{ side, path }}
          onCancel={cancel}
          onOpen={(found) => {
            setAsk(null)
            reload(parent(found))
          }}
        />
      )}
      {ask?.kind === 'edit' && (
        <TextEditor
          place={{ side, path: ask.path }}
          label={session.profileName}
          production={profile?.details.environment === 'production'}
          onClose={(saved) => {
            setAsk(null)
            if (saved) reload(path)
          }}
        />
      )}
    </>
  )

  return {
    elements,
    edit: (name: string) => setAsk({ kind: 'edit', path: full(name) }),
    openMenu: (event: MouseEvent, entries: SftpEntry[]) => {
      event.preventDefault()
      event.stopPropagation()
      setMenu({ x: event.clientX, y: event.clientY, entries })
    },
  }
}
