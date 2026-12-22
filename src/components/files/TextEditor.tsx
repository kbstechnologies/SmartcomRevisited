import { useEffect, useState } from 'react'
import { XMarkIcon } from '@heroicons/react/24/outline'
import { call, messageOf } from '../../lib/api'
import DiffView from './DiffView'
import type { Place, TextFile } from '@shared/files'

const buttonClass =
  'px-3 py-1.5 text-xs rounded border border-gray-600 text-gray-200 hover:bg-gray-700 disabled:opacity-40'

/** Edits one text file where it is. Asks before replacing somebody else's change. */
export default function TextEditor({
  place,
  label,
  production,
  onClose,
}: {
  place: Place
  label: string
  production: boolean
  onClose: (saved: boolean) => void
}) {
  const [file, setFile] = useState<TextFile | null>(null)
  const [text, setText] = useState('')
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [showChanges, setShowChanges] = useState(false)
  const [conflict, setConflict] = useState<string | null>(null)
  const [leaving, setLeaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const changed = file !== null && text !== file.text

  useEffect(() => {
    call<TextFile>('files:read', place).then(
      (opened) => {
        setFile(opened)
        setText(opened.text)
      },
      (reason) => setError(messageOf(reason))
    )
    // The place is fixed for the life of the dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const save = async (replace = false) => {
    if (!file || busy) return
    setBusy(true)
    setError(null)
    setConflict(null)
    try {
      const result = await call<{ file?: TextFile; conflict?: string }>('files:write', {
        place,
        text,
        basedOn: replace ? undefined : { mtimeMs: file.mtimeMs, size: file.size },
      })
      if (result.conflict) setConflict(result.conflict)
      else {
        setFile(result.file!)
        setSaved(true)
        setShowChanges(false)
      }
    } catch (reason) {
      setError(messageOf(reason))
    } finally {
      setBusy(false)
    }
  }

  const close = () => (changed ? setLeaving(true) : onClose(saved))

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-5xl h-[88vh] flex flex-col rounded-lg bg-gray-800 border border-gray-700 shadow-xl">
        <div className="flex items-center gap-2 px-4 py-2.5 border-b border-gray-700">
          <div className="flex-1 min-w-0">
            <div className="text-sm text-gray-100 truncate font-mono">{place.path}</div>
            <div className="text-xs text-gray-400">
              {label}
              {production && <span className="ml-2 text-red-300">Production</span>}
            </div>
          </div>
          <button onClick={close} aria-label="Close" className="p-1 rounded hover:bg-gray-700 text-gray-400">
            <XMarkIcon className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0">
          {file && showChanges ? (
            <DiffView left={file.text} right={text} />
          ) : file ? (
            <textarea
              autoFocus
              aria-label={`Contents of ${place.path}`}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 's') {
                  event.preventDefault()
                  void save()
                }
              }}
              spellCheck={false}
              wrap="off"
              className="w-full h-full resize-none bg-gray-900 p-3 font-mono text-xs text-gray-100 focus:outline-none"
            />
          ) : (
            !error && <p className="p-4 text-xs text-gray-400">Opening…</p>
          )}
        </div>

        {error && <p className="px-4 py-2 text-xs text-red-300 border-t border-gray-700">{error}</p>}
        {conflict && (
          <div className="flex items-center gap-2 px-4 py-2 text-xs text-amber-200 border-t border-gray-700">
            <span className="flex-1">{conflict}</span>
            <button onClick={() => void save(true)} className={buttonClass}>
              Replace it with mine
            </button>
          </div>
        )}
        {leaving && (
          <div className="flex items-center gap-2 px-4 py-2 text-xs text-amber-200 border-t border-gray-700">
            <span className="flex-1">Your changes are not saved.</span>
            <button onClick={() => onClose(saved)} className={buttonClass}>
              Discard changes
            </button>
            <button onClick={() => setLeaving(false)} className={buttonClass}>
              Keep editing
            </button>
          </div>
        )}
        <div className="flex items-center justify-end gap-2 px-4 py-2.5 border-t border-gray-700">
          <span className="flex-1 text-xs text-gray-400">
            {changed ? 'Not saved' : saved ? 'Saved' : ''}
          </span>
          <button
            onClick={() => setShowChanges(!showChanges)}
            disabled={!changed}
            className={buttonClass}
          >
            {showChanges ? 'Back to editing' : 'Show changes'}
          </button>
          <button
            onClick={() => void save()}
            disabled={!changed || busy}
            className="px-3 py-1.5 text-xs rounded bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-40"
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  )
}
