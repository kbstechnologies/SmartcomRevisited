import { useEffect, useState } from 'react'
import { clsx } from 'clsx'
import { XMarkIcon } from '@heroicons/react/24/outline'

interface EditStatus {
  path: string
  label: string
  state: 'watching' | 'saved' | 'conflict' | 'failed'
  message?: string
}

/** Says what happened to a server file being edited in VS Code. Problems stay until closed. */
export default function EditStatusNotice() {
  const [status, setStatus] = useState<EditStatus | null>(null)

  useEffect(() => {
    window.electronAPI.on('file-edit-status', setStatus)
    return () => window.electronAPI.off('file-edit-status', setStatus)
  }, [])

  const problem = status?.state === 'conflict' || status?.state === 'failed'
  useEffect(() => {
    if (!status || problem) return
    const timer = setTimeout(() => setStatus(null), 5000)
    return () => clearTimeout(timer)
  }, [status, problem])

  if (!status) return null
  return (
    <div
      role="status"
      className={clsx(
        'fixed bottom-4 right-4 z-[70] max-w-md flex items-start gap-2 px-3 py-2 rounded border shadow-xl text-xs',
        problem
          ? 'bg-red-950 border-red-800 text-red-200'
          : 'bg-gray-800 border-gray-600 text-gray-200'
      )}
    >
      <span className="flex-1 break-words">
        {status.state === 'watching'
          ? `${status.path} is open in VS Code. Each save goes back to ${status.label} while SmartCOM is running.`
          : status.state === 'saved'
            ? `Saved ${status.path} to ${status.label}.`
            : `Not saved to ${status.label}: ${status.message}`}
      </span>
      <button onClick={() => setStatus(null)} aria-label="Close">
        <XMarkIcon className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}
