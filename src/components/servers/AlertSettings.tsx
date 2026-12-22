import { useEffect, useState } from 'react'
import { call, messageOf } from '../../lib/api'
import type { MonitorSettings } from '@shared/monitor'

const input = 'px-2 py-1 rounded bg-gray-900 border border-gray-600 text-xs text-gray-100'
const button = 'px-3 py-1.5 text-xs rounded border border-gray-600 text-gray-200 hover:bg-gray-700'

/** Where alerts go, and how long history is kept. */
export default function AlertSettings() {
  const [settings, setSettings] = useState<MonitorSettings | null>(null)
  const [webhook, setWebhook] = useState('')
  const [note, setNote] = useState<string | null>(null)

  useEffect(() => {
    call<MonitorSettings>('monitor:settings').then(setSettings, (reason) =>
      setNote(messageOf(reason))
    )
  }, [])
  if (!settings) return note ? <p className="text-xs text-red-300">{note}</p> : null

  const save = async (next: MonitorSettings, address?: string | null) => {
    try {
      const { desktop, retentionDays } = next
      setSettings(
        await call('monitor:save-settings', { desktop, retentionDays, webhook: address })
      )
      setWebhook('')
      setNote('Saved')
    } catch (reason) {
      setNote(messageOf(reason))
    }
  }

  return (
    <div className="space-y-3 text-xs text-gray-200">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={settings.desktop}
          onChange={(event) => void save({ ...settings, desktop: event.target.checked })}
        />
        Show new alerts as desktop notifications
      </label>
      <label className="flex items-center gap-2">
        Keep history for
        <input
          type="number"
          min={1}
          max={365}
          defaultValue={settings.retentionDays}
          onBlur={(event) =>
            void save({ ...settings, retentionDays: Number(event.target.value) || 14 })
          }
          className={`${input} w-16`}
        />
        days
      </label>
      <div className="space-y-1">
        <label htmlFor="alert-webhook">
          Also post alerts to a web address, such as a NOC or chat webhook
        </label>
        <div className="flex gap-2">
          <input
            id="alert-webhook"
            type="password"
            value={webhook}
            onChange={(event) => setWebhook(event.target.value)}
            placeholder={settings.hasWebhook ? 'Set. Enter another to replace it' : 'https://'}
            className={`${input} flex-1`}
          />
          <button onClick={() => void save(settings, webhook)} disabled={!webhook} className={button}>
            Save
          </button>
          {settings.hasWebhook && (
            <>
              <button
                onClick={() =>
                  call('monitor:test-webhook').then(
                    () => setNote('Test alert delivered'),
                    (reason) => setNote(messageOf(reason))
                  )
                }
                className={button}
              >
                Send a test
              </button>
              <button onClick={() => void save(settings, null)} className={button}>
                Remove
              </button>
            </>
          )}
        </div>
      </div>
      {note && <p className="text-gray-400">{note}</p>}
    </div>
  )
}
