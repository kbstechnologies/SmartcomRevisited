import { useEffect, useState } from 'react'
import { call, messageOf } from '../../lib/api'
import type { TaskRun } from '@shared/automation'
import RunView from './RunView'

/** Follows one run until it is over. */
export function useRun(id: string | null): TaskRun | null {
  const [run, setRun] = useState<TaskRun | null>(null)
  useEffect(() => {
    setRun(null)
    if (!id) return
    const load = () => void call<TaskRun>('automation:get-run', { id }).then(setRun, () => undefined)
    load()
    window.electronAPI.on('automation-changed', load)
    return () => window.electronAPI.off('automation-changed', load)
  }, [id])
  return run
}

/** One command on the chosen servers, without saving anything. */
export default function RunCommand({ profileIds }: { profileIds: string[] }) {
  const [command, setCommand] = useState('')
  const [runId, setRunId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const run = useRun(runId)

  const start = async () => {
    setError(null)
    try {
      setRunId((await call<{ id: string }>('automation:run-once', { command, profileIds })).id)
    } catch (reason) {
      if (messageOf(reason) !== 'Cancelled') setError(messageOf(reason))
    }
  }

  return (
    <div className="space-y-2">
      <textarea
        aria-label="Command to run"
        value={command}
        onChange={(event) => setCommand(event.target.value)}
        rows={3}
        spellCheck={false}
        placeholder="Runs on each server, not on this computer"
        className="w-full rounded bg-gray-950 border border-gray-600 p-2 font-mono text-xs text-gray-100"
      />
      <button
        onClick={() => void start()}
        disabled={!command.trim() || run?.status === 'running'}
        className="px-3 py-1.5 text-xs rounded bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-40"
      >
        Run on {profileIds.length} server{profileIds.length === 1 ? '' : 's'}
      </button>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {run && <RunView run={run} />}
    </div>
  )
}
