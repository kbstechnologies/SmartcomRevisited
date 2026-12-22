import { useEffect, useState } from 'react'
import { call, messageOf } from '../lib/api'
import type { LockState } from '@shared/access'
import type { IpcChannel } from '@shared/ipc'

const button =
  'px-3 py-1.5 text-xs rounded border border-gray-500 text-gray-200 hover:bg-gray-600 disabled:opacity-40'

export default function LockSettings() {
  const [state, setState] = useState<LockState | null>(null)
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    call<LockState>('lock:state').then(setState, (reason) => setError(messageOf(reason)))
  }, [])
  if (!state) return null

  const set = async (channel: IpcChannel, data: unknown, done?: string) => {
    setError(null)
    setNotice(null)
    try {
      setState(await call<LockState>(channel, data))
      setCurrent('')
      setNext('')
      setAgain('')
      setNotice(done ?? null)
    } catch (reason) {
      setError(messageOf(reason))
    }
  }
  const configure = (change: Partial<LockState>) => {
    const { idleMinutes, onScreenLock, atStart } = { ...state, ...change }
    void set('lock:configure', { idleMinutes, onScreenLock, atStart })
  }
  const field = (label: string, value: string, onChange: (value: string) => void) => (
    <input
      type="password"
      aria-label={label}
      placeholder={label}
      autoComplete="new-password"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      // This sits inside the settings form, which Enter would save and close.
      onKeyDown={(event) => event.key === 'Enter' && event.preventDefault()}
      className="form-input flex-1"
    />
  )

  return (
    <div className="bg-gray-700 border border-gray-600 rounded-lg p-4 mb-4 space-y-3 text-xs text-gray-200">
      <div>
        <h4 className="text-sm font-medium text-gray-300 mb-1">Lock</h4>
        <p className="text-gray-400">
          Hides SmartCOM until a passphrase is entered. Terminals, schedules and the API keep
          running. It protects an unattended screen; it does not encrypt what is on this computer.
        </p>
      </div>
      <div className="flex gap-2">
        {state.configured && field('Current passphrase', current, setCurrent)}
        {field(state.configured ? 'New passphrase' : 'Passphrase', next, setNext)}
        {field('Again', again, setAgain)}
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          disabled={!next || (state.configured && !current)}
          onClick={() =>
            next === again
              ? void set('lock:set-passphrase', { current, next }, 'Passphrase saved.')
              : setError('The two passphrases are not the same')
          }
          className={button}
        >
          {state.configured ? 'Change passphrase' : 'Set passphrase'}
        </button>
        {state.configured && (
          <>
            <button
              type="button"
              disabled={!current}
              onClick={() => void set('lock:set-passphrase', { current, next: '' }, 'Lock removed.')}
              className={button}
            >
              Remove
            </button>
            <button
              type="button"
              onClick={() => void call('lock:lock').catch((reason) => setError(messageOf(reason)))}
              className={button}
            >
              Lock now
            </button>
          </>
        )}
      </div>
      {state.configured && (
        <div className="space-y-2">
          <label className="flex items-center gap-2">
            Lock after
            <select
              value={state.idleMinutes}
              onChange={(event) => configure({ idleMinutes: Number(event.target.value) })}
              className="px-2 py-1 rounded bg-gray-800 border border-gray-600"
            >
              {[...new Set([0, 5, 10, 15, 30, 60, state.idleMinutes])]
                .sort((a, b) => a - b)
                .map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {minutes === 0 ? 'Never' : `${minutes} minutes`}
                  </option>
                ))}
            </select>
            without use of the computer
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={state.onScreenLock}
              onChange={(event) => configure({ onScreenLock: event.target.checked })}
            />
            Lock when the computer locks
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={state.atStart}
              onChange={(event) => configure({ atStart: event.target.checked })}
            />
            Start locked
          </label>
        </div>
      )}
      {notice && <p className="text-green-300">{notice}</p>}
      {error && <p className="text-red-300">{error}</p>}
    </div>
  )
}
