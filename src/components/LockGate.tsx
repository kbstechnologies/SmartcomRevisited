import { useEffect, useRef, useState, type ReactNode } from 'react'
import { call, messageOf } from '../lib/api'
import type { LockState } from '@shared/access'

/**
 * Covers the window while SmartCOM is locked. The main process refuses every
 * request until it is unlocked, so nothing is started before the first unlock.
 */
export default function LockGate({ children }: { children: ReactNode }) {
  const [locked, setLocked] = useState<boolean | null>(null)
  const [started, setStarted] = useState(false)
  const content = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const apply = (state: LockState) => {
      setLocked(state.locked)
      if (!state.locked) setStarted(true)
    }
    window.electronAPI.on('lock-changed', apply)
    call<LockState>('lock:state').then(apply, () => {
      setLocked(false)
      setStarted(true)
    })
    return () => window.electronAPI.off('lock-changed', apply)
  }, [])

  useEffect(() => {
    // Terminals stay mounted, out of sight and out of reach of the keyboard.
    if (content.current) content.current.inert = locked === true
    if (locked) (document.activeElement as HTMLElement | null)?.blur()
  }, [locked, started])

  return (
    <>
      {started && (
        <div ref={content} className="contents">
          {children}
        </div>
      )}
      {locked && <LockScreen />}
    </>
  )
}

function LockScreen() {
  const [passphrase, setPassphrase] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const unlock = async () => {
    setBusy(true)
    setError(null)
    try {
      await call('lock:unlock', { passphrase })
    } catch (reason) {
      setError(messageOf(reason))
      setPassphrase('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-gray-900">
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void unlock()
        }}
        className="w-72 space-y-3 text-center"
      >
        <h1 className="text-lg text-gray-100">SmartCOM is locked</h1>
        <p className="text-xs text-gray-400">Terminals and schedules are still running.</p>
        <input
          autoFocus
          type="password"
          aria-label="Passphrase"
          placeholder="Passphrase"
          value={passphrase}
          onChange={(event) => setPassphrase(event.target.value)}
          className="w-full px-3 py-2 rounded bg-gray-800 border border-gray-600 text-sm text-white"
        />
        {error && <p className="text-xs text-red-300">{error}</p>}
        <button
          disabled={busy || !passphrase}
          className="w-full px-3 py-2 text-sm rounded bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-40"
        >
          {busy ? 'Checking…' : 'Unlock'}
        </button>
      </form>
    </div>
  )
}
