import { useEffect, useMemo, useState } from 'react'
import { XMarkIcon } from '@heroicons/react/24/outline'
import { useStore } from '../../store/useStore'
import { call, messageOf } from '../../lib/api'
import { formatSftpBytes } from '@shared/sftp'
import FileJobsList, { useFileJobs } from './FileJobsList'
import DiffView from './DiffView'
import type {
  FolderSync,
  Place,
  SideRef,
  SyncPlan,
  TextFile,
  TreeDifference,
} from '@shared/files'

const inputClass =
  'w-full px-2 py-1.5 rounded bg-gray-800 border border-gray-600 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-blue-500'
const buttonClass =
  'px-3 py-1.5 text-xs rounded bg-gray-700 border border-gray-600 text-gray-200 hover:bg-gray-600 disabled:opacity-40'

const blank = (left?: Place): FolderSync => ({
  name: '',
  left: left ?? { side: { kind: 'local' }, path: '' },
  right: { side: { kind: 'local' }, path: '' },
  options: { direction: 'left-to-right', deleteExtra: false, compareBy: 'time', exclude: [] },
})

const STATE_TEXT = {
  left: 'Only on the left',
  right: 'Only on the right',
  different: 'Different',
  same: 'Same',
} as const

function PlacePicker({
  title,
  place,
  onChange,
}: {
  title: string
  place: Place
  onChange: (place: Place) => void
}) {
  const profiles = useStore((state) => state.profiles)
  const servers = profiles.filter((profile) => profile.transport === 'ssh')
  const value = place.side.kind === 'profile' ? place.side.profileId : 'local'

  return (
    <fieldset className="flex-1 min-w-0 space-y-1">
      <legend className="text-xs font-medium text-gray-300">{title}</legend>
      <select
        aria-label={`${title}: where`}
        value={value}
        onChange={(event) => {
          const side: SideRef =
            event.target.value === 'local'
              ? { kind: 'local' }
              : { kind: 'profile', profileId: event.target.value }
          onChange({ side, path: '' })
        }}
        className={inputClass}
      >
        <option value="local">This computer</option>
        {servers.map((profile) => (
          <option key={profile.id} value={profile.id}>
            {profile.name}
          </option>
        ))}
      </select>
      <div className="flex gap-1">
        <input
          aria-label={`${title}: folder`}
          value={place.path}
          onChange={(event) => onChange({ ...place, path: event.target.value })}
          placeholder={place.side.kind === 'local' ? 'C:\\configs' : '/etc/app'}
          className={`${inputClass} font-mono`}
        />
        {place.side.kind === 'local' && (
          <button
            onClick={async () => {
              const picked = await call<string | null>('files:pick-folder')
              if (picked) onChange({ ...place, path: picked })
            }}
            className={buttonClass}
          >
            Browse
          </button>
        )}
      </div>
    </fieldset>
  )
}

/** Compares two folders anywhere, and makes one match the other. */
export default function SyncPanel({ onClose }: { onClose: () => void }) {
  const [syncs, setSyncs] = useState<FolderSync[]>([])
  const [sync, setSync] = useState<FolderSync>(() => {
    const from = useStore.getState().syncFrom
    return blank(from ?? undefined)
  })
  const [exclude, setExclude] = useState('')
  const [differences, setDifferences] = useState<TreeDifference[] | null>(null)
  const [plan, setPlan] = useState<SyncPlan | null>(null)
  const [files, setFiles] = useState<{ path: string; left: TextFile; right: TextFile } | null>(null)
  const [showSame, setShowSame] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const jobs = useFileJobs()

  useEffect(() => {
    call<FolderSync[]>('files:syncs').then(setSyncs, (reason) => setError(messageOf(reason)))
  }, [])

  const change = (next: Partial<FolderSync>) => {
    setSync((current) => ({ ...current, ...next }))
    // What is on screen would no longer be what runs.
    setPlan(null)
    setDifferences(null)
    setFiles(null)
  }
  const option = (next: Partial<FolderSync['options']>) =>
    change({ options: { ...sync.options, ...next } })

  const full = (): FolderSync => ({
    ...sync,
    name: sync.name.trim() || 'Folder sync',
    options: {
      ...sync.options,
      exclude: exclude
        .split(/[\n,]/)
        .map((item) => item.trim())
        .filter(Boolean),
    },
  })

  const run = async (label: string, work: () => Promise<void>) => {
    setBusy(label)
    setError(null)
    try {
      await work()
    } catch (reason) {
      if (messageOf(reason) !== 'Cancelled') setError(messageOf(reason))
    } finally {
      setBusy(null)
    }
  }

  const ready = sync.left.path.trim() !== '' && sync.right.path.trim() !== ''
  const shown = useMemo(
    () => (differences ?? []).filter((item) => showSame || item.state !== 'same'),
    [differences, showSame]
  )
  const join = (place: Place, relative: string): Place => ({
    ...place,
    path: `${place.path.replace(/[\\/]$/, '')}/${relative}`,
  })
  const deletions = plan?.actions.filter((action) => action.kind === 'delete').length ?? 0

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-4xl h-[88vh] flex flex-col rounded-lg bg-gray-800 border border-gray-700 shadow-xl">
        <div className="flex items-center gap-3 px-4 py-3 border-b border-gray-700">
          <h2 className="text-sm font-medium text-gray-100">Compare and sync folders</h2>
          {syncs.length > 0 && (
            <select
              aria-label="Saved syncs"
              value={sync.id ?? ''}
              onChange={(event) => {
                const found = syncs.find((item) => item.id === event.target.value)
                change(found ?? blank())
                if (!found) setSync(blank())
                setExclude(found?.options.exclude.join(', ') ?? '')
              }}
              className={`${inputClass} !w-56`}
            >
              <option value="">New sync</option>
              {syncs.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          )}
          <div className="flex-1" />
          <button onClick={onClose} aria-label="Close" className="p-1 rounded hover:bg-gray-700 text-gray-400">
            <XMarkIcon className="w-4 h-4" />
          </button>
        </div>

        <div className="px-4 py-3 border-b border-gray-700 space-y-3">
          <div className="flex gap-4">
            <PlacePicker title="Left" place={sync.left} onChange={(left) => change({ left })} />
            <PlacePicker title="Right" place={sync.right} onChange={(right) => change({ right })} />
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs text-gray-300">
            <select
              aria-label="Direction"
              value={sync.options.direction}
              onChange={(event) =>
                option({ direction: event.target.value as FolderSync['options']['direction'] })
              }
              className={`${inputClass} !w-60`}
            >
              <option value="left-to-right">Make the right match the left</option>
              <option value="right-to-left">Make the left match the right</option>
              <option value="both">Newer files win, both ways</option>
            </select>
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={sync.options.deleteExtra && sync.options.direction !== 'both'}
                disabled={sync.options.direction === 'both'}
                onChange={(event) => option({ deleteExtra: event.target.checked })}
              />
              Delete what the source does not have
            </label>
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={sync.options.compareBy === 'content'}
                onChange={(event) =>
                  option({ compareBy: event.target.checked ? 'content' : 'time' })
                }
              />
              Check contents, not just size and time
            </label>
            <input
              aria-label="Leave out"
              value={exclude}
              onChange={(event) => {
                setExclude(event.target.value)
                setPlan(null)
              }}
              placeholder="Leave out, such as *.log, node_modules"
              className={`${inputClass} !w-64`}
            />
          </div>
          <div className="flex items-center gap-2">
            <button
              disabled={!ready || busy !== null}
              onClick={() =>
                void run('compare', async () => {
                  setPlan(null)
                  setFiles(null)
                  setDifferences(await call('files:compare-folders', full()))
                })
              }
              className={buttonClass}
            >
              {busy === 'compare' ? 'Comparing…' : 'Compare'}
            </button>
            <button
              disabled={!ready || busy !== null}
              onClick={() =>
                void run('plan', async () => {
                  setDifferences(null)
                  setFiles(null)
                  setPlan(await call<SyncPlan>('files:plan-sync', full()))
                })
              }
              className={buttonClass}
            >
              {busy === 'plan' ? 'Working it out…' : 'Preview sync'}
            </button>
            <div className="flex-1" />
            <input
              aria-label="Name"
              value={sync.name}
              onChange={(event) => setSync({ ...sync, name: event.target.value })}
              placeholder="Name, to save it"
              className={`${inputClass} !w-48`}
            />
            <button
              disabled={!ready || !sync.name.trim()}
              onClick={() =>
                void run('save', async () => {
                  const list = await call<FolderSync[]>('files:save-sync', full())
                  setSyncs(list)
                  setSync({ ...full(), id: sync.id ?? list.at(-1)?.id })
                })
              }
              className={buttonClass}
            >
              Save
            </button>
            {sync.id && (
              <button
                onClick={() =>
                  void run('delete', async () => {
                    setSyncs(await call('files:delete-sync', { id: sync.id }))
                    setSync(blank())
                  })
                }
                className={buttonClass}
              >
                Remove
              </button>
            )}
          </div>
          {error && <p className="text-xs text-red-300">{error}</p>}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto">
          {files ? (
            <div className="h-full flex flex-col">
              <div className="flex items-center gap-2 px-4 py-2 text-xs text-gray-300 border-b border-gray-700">
                <button onClick={() => setFiles(null)} className={buttonClass}>
                  Back
                </button>
                <span className="font-mono">{files.path}</span>
              </div>
              <div className="flex-1 min-h-0">
                <DiffView left={files.left.text} right={files.right.text} />
              </div>
            </div>
          ) : plan ? (
            <>
              <div className="sticky top-0 flex items-center gap-3 px-4 py-2 bg-gray-800 border-b border-gray-700 text-xs text-gray-200">
                <span className="flex-1">
                  {plan.actions.length === 0
                    ? 'Nothing to do.'
                    : `${plan.actions.length - deletions} to copy or create (${formatSftpBytes(plan.bytes)}), ${deletions} to delete. Nothing has changed yet.`}
                </span>
                {plan.actions.length > 0 && (
                  <button
                    disabled={busy !== null}
                    onClick={() =>
                      void run('sync', async () => {
                        await call('files:run-sync', { planId: plan.id })
                        setPlan(null)
                      })
                    }
                    className="px-3 py-1.5 rounded bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-40"
                  >
                    Run this sync
                  </button>
                )}
              </div>
              {plan.actions.slice(0, 1000).map((action) => (
                <div
                  key={`${action.kind} ${action.on} ${action.path}`}
                  className={`flex gap-3 px-4 py-1 text-xs ${action.kind === 'delete' ? 'text-red-300' : 'text-gray-200'}`}
                >
                  <span className="w-32 shrink-0 text-gray-400">
                    {{ copy: 'Copy', mkdir: 'Create folder', delete: 'Delete' }[action.kind]}
                    {action.kind === 'delete' ? ' from ' : ' to '}
                    {action.on}
                  </span>
                  <span className="font-mono truncate">{action.path}</span>
                </div>
              ))}
              {plan.skipped.slice(0, 200).map((item) => (
                <div key={item.path} className="flex gap-3 px-4 py-1 text-xs text-gray-500">
                  <span className="w-32 shrink-0">Left alone</span>
                  <span className="font-mono truncate">{item.path}</span>
                  <span>{item.reason}</span>
                </div>
              ))}
            </>
          ) : differences ? (
            <>
              <label className="flex items-center gap-2 px-4 py-2 text-xs text-gray-300 border-b border-gray-700">
                <input
                  type="checkbox"
                  checked={showSame}
                  onChange={(event) => setShowSame(event.target.checked)}
                />
                Show the {differences.filter((item) => item.state === 'same').length} that are the
                same
              </label>
              {shown.length === 0 && (
                <p className="p-6 text-center text-sm text-gray-400">These folders match.</p>
              )}
              {shown.slice(0, 2000).map((item) => (
                <div key={item.path} className="flex items-center gap-3 px-4 py-1 text-xs">
                  <span className="w-32 shrink-0 text-gray-400">{STATE_TEXT[item.state]}</span>
                  <span className="flex-1 font-mono truncate text-gray-200">{item.path}</span>
                  {item.state === 'different' &&
                    item.left?.kind === 'file' &&
                    item.right?.kind === 'file' && (
                      <button
                        onClick={() =>
                          void run('file', async () =>
                            setFiles({
                              path: item.path,
                              ...(await call<{ left: TextFile; right: TextFile }>(
                                'files:compare-files',
                                {
                                  left: join(sync.left, item.path),
                                  right: join(sync.right, item.path),
                                }
                              )),
                            })
                          )
                        }
                        className="text-blue-300 hover:text-blue-200"
                      >
                        Show changes
                      </button>
                    )}
                </div>
              ))}
            </>
          ) : (
            <p className="p-8 text-center text-sm text-gray-500">
              Choose two folders. Previewing shows every change before anything happens.
            </p>
          )}
        </div>

        <FileJobsList jobs={jobs} />
      </div>
    </div>
  )
}
