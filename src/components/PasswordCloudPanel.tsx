import { useEffect, useState } from 'react'
import { CloudIcon } from '@heroicons/react/24/outline'
import type { IpcChannel } from '@shared/ipc'

/**
 * Cloud sync for the password manager (1.8.3).
 *
 * Entries sync per user through the SmartCom Cloud vault, encrypted on this
 * computer with the vault passphrase before they leave it. A forgotten
 * passphrase is recovered with an emailed code AND an authenticator code
 * (Nathan, 2026-12-12). Nothing here ever receives a stored password: the
 * main process answers with names, counts and states only.
 */

interface PanelStatus {
  cloud: { enabled: boolean; signedIn: boolean; error?: { kind: string; message: string } | null }
  vault: { exists: boolean | null; unlocked: boolean; itemCount: number; lastError: string | null }
  recovery: { available: boolean; escrowed: boolean; mfaEnabled: boolean } | null
  lastSync: {
    at: string
    result?: { pushed: number; pulled: number; deletedLocal: number; deletedRemote: number; skipped: string[] }
    error?: string
  } | null
}

type Mode = 'idle' | 'create' | 'recover-start' | 'recover-codes'

export default function PasswordCloudPanel({ onSynced }: { onSynced: () => void }) {
  const [status, setStatus] = useState<PanelStatus | null>(null)
  const [mode, setMode] = useState<Mode>('idle')
  const [passphrase, setPassphrase] = useState('')
  const [confirm, setConfirm] = useState('')
  const [emailCode, setEmailCode] = useState('')
  const [totp, setTotp] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const call = async (channel: IpcChannel, data?: unknown): Promise<PanelStatus | null> => {
    setBusy(true)
    setError(null)
    try {
      const response = await window.electronAPI.invoke<PanelStatus>(channel, data)
      if (!response.success) {
        setError(response.error ?? 'That did not work.')
        return null
      }
      return response.data ?? null
    } finally {
      setBusy(false)
    }
  }

  const refresh = async () => {
    const next = await call('vault:status')
    if (next) setStatus(next)
  }

  useEffect(() => {
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, [])

  const clearInputs = () => {
    setPassphrase('')
    setConfirm('')
    setEmailCode('')
    setTotp('')
  }

  const after = (next: PanelStatus | null) => {
    if (!next) return
    setStatus(next)
    clearInputs()
    setMode('idle')
    onSynced()
  }

  const newPassphraseProblem = (): string | null => {
    if (passphrase.length < 12) return 'Use at least 12 characters for the vault passphrase.'
    if (passphrase !== confirm) return 'The two passphrases do not match.'
    return null
  }

  const inputClass =
    'w-full px-2 py-1.5 rounded bg-gray-900 border border-gray-700 text-sm text-gray-100 focus:outline-none focus:border-blue-500'
  const button = 'px-3 py-1.5 rounded text-sm bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50'
  const quiet = 'px-3 py-1.5 rounded text-sm text-gray-300 hover:bg-gray-700 disabled:opacity-50'

  let body: JSX.Element

  if (!status) {
    body = <p className="text-xs text-gray-500">Checking cloud sync…</p>
  } else if (!status.cloud.enabled || !status.cloud.signedIn) {
    body = (
      <p className="text-xs text-gray-400">
        Sign in to SmartCom Cloud (Settings → Cloud) to sync these passwords to your other computers. They are encrypted
        here first, with a vault passphrase only you know.
      </p>
    )
  } else if (status.vault.unlocked) {
    const last = status.lastSync
    body = (
      <div className="space-y-2">
        <p className="text-xs text-green-400">
          Syncing through your cloud vault.
          {last?.result &&
            ` Last sync ${new Date(last.at).toLocaleTimeString()}: ${last.result.pushed} sent, ${last.result.pulled} received` +
              (last.result.deletedLocal + last.result.deletedRemote > 0
                ? `, ${last.result.deletedLocal + last.result.deletedRemote} deleted`
                : '') +
              '.'}
        </p>
        {last?.error && <p className="text-xs text-red-400">Last sync failed: {last.error}</p>}
        {last?.result && last.result.skipped.length > 0 && (
          <p className="text-xs text-amber-400">Not synced (could not read): {last.result.skipped.join(', ')}</p>
        )}
        {status.recovery && !status.recovery.available && (
          <p className="text-xs text-gray-500">This server does not offer passphrase recovery.</p>
        )}
        {status.recovery?.available && !status.recovery.mfaEnabled && (
          <p className="text-xs text-amber-400">
            Turn on two-factor authentication for your cloud account, or a forgotten vault passphrase cannot be
            recovered.
          </p>
        )}
        <div className="flex gap-2">
          <button disabled={busy} onClick={async () => after(await call('passwords:sync'))} className={button}>
            Sync now
          </button>
          <button disabled={busy} onClick={async () => after(await call('vault:lock'))} className={quiet}>
            Lock vault
          </button>
        </div>
      </div>
    )
  } else if (status.vault.exists !== true || mode === 'create') {
    body =
      mode === 'create' ? (
        <div className="space-y-2">
          <p className="text-xs text-gray-400">
            Choose a vault passphrase. It encrypts your passwords on this computer before they are uploaded. If you
            forget it, you can recover it with an emailed code plus your authenticator app (two-factor must be on).
          </p>
          <input type="password" autoComplete="new-password" placeholder="Vault passphrase" value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)} className={inputClass} />
          <input type="password" autoComplete="new-password" placeholder="Same passphrase again" value={confirm}
            onChange={(e) => setConfirm(e.target.value)} className={inputClass} />
          <div className="flex gap-2">
            <button
              disabled={busy}
              className={button}
              onClick={async () => {
                const problem = newPassphraseProblem()
                if (problem) return setError(problem)
                after(await call('vault:create', { passphrase }))
              }}
            >
              Create vault and sync
            </button>
            <button disabled={busy} className={quiet} onClick={() => { clearInputs(); setMode('idle') }}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-gray-400">Sync these passwords to your other computers through your cloud vault.</p>
          <button disabled={busy} className={button} onClick={() => setMode('create')}>
            Turn on sync
          </button>
        </div>
      )
  } else if (mode === 'recover-start') {
    body = (
      <div className="space-y-2">
        <p className="text-xs text-gray-400">
          We will email a recovery code to your cloud account address. You will also need a code from your
          authenticator app.
        </p>
        <div className="flex gap-2">
          <button
            disabled={busy}
            className={button}
            onClick={async () => {
              setBusy(true)
              setError(null)
              const response = await window.electronAPI.invoke('vault:recovery-start')
              setBusy(false)
              if (!response.success) return setError(response.error ?? 'Could not start recovery.')
              setMode('recover-codes')
            }}
          >
            Email me a code
          </button>
          <button disabled={busy} className={quiet} onClick={() => setMode('idle')}>
            Cancel
          </button>
        </div>
      </div>
    )
  } else if (mode === 'recover-codes') {
    body = (
      <div className="space-y-2">
        <p className="text-xs text-gray-400">Enter both codes and a new vault passphrase.</p>
        <div className="grid grid-cols-2 gap-2">
          <input inputMode="numeric" placeholder="Emailed code" value={emailCode}
            onChange={(e) => setEmailCode(e.target.value)} className={inputClass} />
          <input inputMode="numeric" placeholder="Authenticator code" value={totp}
            onChange={(e) => setTotp(e.target.value)} className={inputClass} />
          <input type="password" autoComplete="new-password" placeholder="New vault passphrase" value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)} className={inputClass} />
          <input type="password" autoComplete="new-password" placeholder="Same passphrase again" value={confirm}
            onChange={(e) => setConfirm(e.target.value)} className={inputClass} />
        </div>
        <div className="flex gap-2">
          <button
            disabled={busy}
            className={button}
            onClick={async () => {
              const problem = newPassphraseProblem()
              if (problem) return setError(problem)
              after(await call('vault:recovery-complete', { emailCode, totp, newPassphrase: passphrase }))
            }}
          >
            Recover and sync
          </button>
          <button disabled={busy} className={quiet} onClick={() => { clearInputs(); setMode('idle') }}>
            Cancel
          </button>
        </div>
      </div>
    )
  } else {
    body = (
      <div className="space-y-2">
        <p className="text-xs text-gray-400">Unlock your cloud vault to sync passwords on this computer.</p>
        <div className="flex gap-2">
          <input type="password" autoComplete="current-password" placeholder="Vault passphrase" value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            onKeyDown={async (e) => { if (e.key === 'Enter' && passphrase) after(await call('vault:unlock', { passphrase })) }}
            className={inputClass} />
          <button disabled={busy || !passphrase} className={button}
            onClick={async () => after(await call('vault:unlock', { passphrase }))}>
            Unlock
          </button>
        </div>
        <button disabled={busy} className="text-xs text-blue-400 hover:underline" onClick={() => setMode('recover-start')}>
          Forgot the vault passphrase?
        </button>
      </div>
    )
  }

  return (
    <div className="rounded border border-gray-700 bg-gray-900/40 p-3 space-y-2">
      <h3 className="flex items-center gap-2 text-xs font-medium text-gray-200">
        <CloudIcon className="w-4 h-4" />
        Cloud sync
      </h3>
      {body}
      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  )
}
