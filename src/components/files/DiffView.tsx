import { useMemo } from 'react'
import { clsx } from 'clsx'
import { diffLines } from '@shared/diff'

/** Unchanged lines kept around each change. */
const CONTEXT = 3

/** Two versions of a text, with the unchanged stretches folded away. */
export default function DiffView({ left, right }: { left: string; right: string }) {
  const lines = useMemo(() => diffLines(left, right), [left, right])

  if (!lines) {
    return (
      <p className="p-4 text-xs text-gray-400">
        These files are too different to compare line by line.
      </p>
    )
  }
  if (lines.every((line) => line.kind === 'same')) {
    return <p className="p-4 text-xs text-gray-400">The text is the same.</p>
  }

  const near = lines.map((_line, index) =>
    lines.slice(Math.max(0, index - CONTEXT), index + CONTEXT + 1).some((l) => l.kind !== 'same')
  )

  return (
    <div className="font-mono text-xs leading-5 overflow-auto h-full">
      {lines.map((line, index) =>
        near[index] ? (
          <div
            key={index}
            className={clsx(
              'flex whitespace-pre',
              line.kind === 'left' && 'bg-red-950/60 text-red-200',
              line.kind === 'right' && 'bg-green-950/60 text-green-200',
              line.kind === 'same' && 'text-gray-400'
            )}
          >
            <span className="w-10 shrink-0 text-right pr-2 text-gray-600">{line.left}</span>
            <span className="w-10 shrink-0 text-right pr-2 text-gray-600">{line.right}</span>
            <span className="w-4 shrink-0">
              {line.kind === 'left' ? '-' : line.kind === 'right' ? '+' : ' '}
            </span>
            <span>{line.text}</span>
          </div>
        ) : near[index - 1] || index === 0 ? (
          <div key={index} className="px-2 text-gray-600">
            …
          </div>
        ) : null
      )}
    </div>
  )
}
