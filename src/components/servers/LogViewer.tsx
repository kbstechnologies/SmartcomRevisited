import { useEffect, useRef, useState } from 'react'
import { call, messageOf } from '../../lib/api'
import type { LogFollowEvent, LogSource } from '@shared/services'

/** Enough to scroll back through, not enough to slow the window down. */
const MAX_CHARACTERS = 400_000

/** A server's log, read once or followed live. */
export default function LogViewer({ profileId, source }: { profileId: string; source: LogSource }) {
  const [text, setText] = useState('')
  const [live, setLive] = useState(true)
  const [filter, setFilter] = useState('')
  const [error, setError] = useState<string | null>(null)
  const box = useRef<HTMLPreElement>(null)
  const atEnd = useRef(true)
  const key = JSON.stringify(source)

  useEffect(() => {
    setText('')
    setError(null)
    let gone = false
    if (!live) {
      call<string>('server-logs:read', { profileId, source, lines: 1000 }).then(
        (read) => !gone && setText(read),
        (reason) => !gone && setError(messageOf(reason))
      )
      return () => {
        gone = true
      }
    }

    let id: string | null = null
    // Lines can arrive before the answer that says which log they are from.
    const early: LogFollowEvent[] = []
    const take = (event: LogFollowEvent) => {
      if (event.id !== id) return
      if (event.text) setText((current) => (current + event.text).slice(-MAX_CHARACTERS))
      if (event.ended) setError(event.error ?? 'The log ended')
    }
    const listen = (event: LogFollowEvent) => (id ? take(event) : void early.push(event))
    window.electronAPI.on('log-follow', listen)
    call<{ id: string }>('server-logs:follow', { profileId, source }).then(
      (started) => {
        if (gone) {
          void call('server-logs:stop', started)
          return
        }
        id = started.id
        early.forEach(take)
      },
      (reason) => setError(messageOf(reason))
    )
    return () => {
      gone = true
      window.electronAPI.off('log-follow', listen)
      if (id) void call('server-logs:stop', { id })
    }
    // `key` stands for `source`, which is a new object on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileId, key, live])

  const needle = filter.trim().toLowerCase()
  const shown = needle
    ? text
        .split('\n')
        .filter((line) => line.toLowerCase().includes(needle))
        .join('\n')
    : text

  useEffect(() => {
    if (atEnd.current && box.current) box.current.scrollTop = box.current.scrollHeight
  }, [shown])

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center gap-3 pb-2 text-xs text-gray-300">
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
          Follow live
        </label>
        <input
          type="search"
          aria-label="Filter lines"
          placeholder="Filter lines"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          className="w-56 px-2 py-1 rounded bg-gray-900 border border-gray-600"
        />
        {error && <span className="text-red-300 truncate">{error}</span>}
      </div>
      <pre
        ref={box}
        onScroll={(event) => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget
          atEnd.current = scrollHeight - scrollTop - clientHeight < 40
        }}
        className="flex-1 min-h-0 overflow-auto rounded bg-gray-950 border border-gray-700 p-2 font-mono text-[11px] leading-4 text-gray-200 whitespace-pre-wrap break-all"
      >
        {shown || (error ? '' : 'Waiting for lines…')}
      </pre>
    </div>
  )
}
