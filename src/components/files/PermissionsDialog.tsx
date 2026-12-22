import { useState } from 'react'
import { formatMode } from '@shared/files'

const WHO = ['Owner', 'Group', 'Everyone'] as const
const WHAT = [
  ['Read', 4],
  ['Write', 2],
  ['Run', 1],
] as const

/** Read, write and run for owner, group and everyone, as boxes or as a number. */
export default function PermissionsDialog({
  names,
  initial,
  hasFolder,
  onApply,
  onCancel,
}: {
  names: string[]
  initial: number
  hasFolder: boolean
  onApply: (mode: number, recursive: boolean) => void
  onCancel: () => void
}) {
  const [mode, setMode] = useState(initial)
  const [typed, setTyped] = useState(initial.toString(8).padStart(3, '0'))
  const [recursive, setRecursive] = useState(false)
  const valid = /^[0-7]{3,4}$/.test(typed)

  const update = (next: number) => {
    setMode(next)
    setTyped(next.toString(8).padStart(3, '0'))
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4">
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (valid) onApply(mode, recursive)
        }}
        className="w-full max-w-sm rounded-lg bg-gray-800 border border-gray-700 shadow-xl p-4 space-y-3 text-sm text-gray-200"
      >
        <h2 className="font-medium truncate">
          Permissions of {names.length === 1 ? names[0] : `${names.length} items`}
        </h2>
        <table className="w-full text-xs">
          <thead>
            <tr>
              <th />
              {WHAT.map(([label]) => (
                <th key={label} className="font-medium text-gray-400 pb-1">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {WHO.map((who, index) => (
              <tr key={who}>
                <td className="py-1 text-gray-300">{who}</td>
                {WHAT.map(([label, bit]) => {
                  const mask = bit << ((2 - index) * 3)
                  return (
                    <td key={label} className="text-center">
                      <input
                        type="checkbox"
                        aria-label={`${who}: ${label}`}
                        checked={(mode & mask) !== 0}
                        onChange={() => update(mode ^ mask)}
                      />
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
        <div className="flex items-center gap-2 text-xs">
          <label htmlFor="mode-number">As a number</label>
          <input
            id="mode-number"
            value={typed}
            onChange={(event) => {
              setTyped(event.target.value)
              if (/^[0-7]{3,4}$/.test(event.target.value)) setMode(parseInt(event.target.value, 8))
            }}
            className="w-20 px-2 py-1 rounded bg-gray-900 border border-gray-600 font-mono"
          />
          <span className="font-mono text-gray-400">{formatMode(mode)}</span>
        </div>
        {hasFolder && (
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={recursive}
              onChange={(event) => setRecursive(event.target.checked)}
            />
            Also change everything inside
          </label>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 text-xs rounded border border-gray-600 hover:bg-gray-700"
          >
            Cancel
          </button>
          <button
            disabled={!valid}
            className="px-3 py-1.5 text-xs rounded bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-40"
          >
            Change
          </button>
        </div>
      </form>
    </div>
  )
}
