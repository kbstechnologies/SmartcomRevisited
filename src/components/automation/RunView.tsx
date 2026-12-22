import { useState } from 'react'
import { ChevronRightIcon } from '@heroicons/react/24/outline'
import { clsx } from 'clsx'
import { call } from '../../lib/api'
import type { ServerRunStatus, TaskRun } from '@shared/automation'

export const RUN_LABEL: Record<ServerRunStatus, string> = {
  waiting: 'Waiting',
  running: 'Running',
  success: 'Done',
  failed: 'Failed',
  skipped: 'Skipped',
  cancelled: 'Stopped',
}
const color = (status: ServerRunStatus) =>
  status === 'failed' ? 'text-red-300' : status === 'success' ? 'text-green-300' : 'text-gray-300'

const TRIGGER = { manual: 'By hand', schedule: 'On schedule', after: 'After another task', api: 'Through the API' }

/** What one run did, server by server. Failures start open. */
export default function RunView({ run }: { run: TaskRun }) {
  const [toggled, setToggled] = useState<Set<string>>(new Set())
  return (
    <div className="space-y-3 text-xs text-gray-200">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className={color(run.status)}>
          {run.dryRun && 'Dry run: '}
          {RUN_LABEL[run.status]}
        </span>
        <span className="text-gray-400">
          {TRIGGER[run.trigger]}
          {run.requestedBy && `, for ${run.requestedBy}`}
        </span>
        <span className="text-gray-400">{new Date(run.startedAt).toLocaleString()}</span>
        {run.status === 'running' && (
          <button
            onClick={() => void call('automation:cancel', { id: run.id })}
            className="px-2 py-1 rounded border border-gray-600 hover:bg-gray-700"
          >
            Stop
          </button>
        )}
      </div>
      {run.error && <p className="text-red-300 whitespace-pre-wrap">{run.error}</p>}
      {run.summary && <pre className="whitespace-pre-wrap font-mono text-[11px]">{run.summary}</pre>}
      {run.servers.map((server) => {
        const open = toggled.has(server.profileId) !== (server.status === 'failed' || run.servers.length === 1)
        return (
          <div key={server.profileId} className="rounded border border-gray-700">
            <button
              onClick={() => {
                const next = new Set(toggled)
                if (!next.delete(server.profileId)) next.add(server.profileId)
                setToggled(next)
              }}
              aria-expanded={open}
              className="w-full flex items-center gap-2 px-2 py-1.5 text-left hover:bg-gray-700/40"
            >
              <ChevronRightIcon className={clsx('w-3 h-3 text-gray-400', open && 'rotate-90')} />
              <span className="flex-1 truncate">{server.name}</span>
              {server.attempts > 1 && <span className="text-gray-400">{server.attempts} tries</span>}
              <span className={color(server.status)}>{RUN_LABEL[server.status]}</span>
            </button>
            {open && (
              <div className="px-3 pb-2 space-y-2">
                {server.error && <p className="text-red-300">{server.error}</p>}
                {server.steps.map((step, index) => (
                  <div key={index}>
                    <div className="flex gap-3 text-gray-400">
                      <span>{step.name}</span>
                      <span>code {step.code ?? '?'}</span>
                      <span>{(step.durationMs / 1000).toFixed(1)} s</span>
                    </div>
                    <pre className="max-h-64 overflow-auto rounded bg-gray-950 p-2 font-mono text-[11px] whitespace-pre-wrap break-all">
                      {step.output || 'No output'}
                      {step.truncated && '\n… the rest was not kept'}
                    </pre>
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
