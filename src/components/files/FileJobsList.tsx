import { useEffect, useRef, useState } from 'react'
import { XMarkIcon } from '@heroicons/react/24/outline'
import { call } from '../../lib/api'
import { formatSftpBytes } from '@shared/sftp'
import type { FileJob } from '@shared/files'

const STATUS = {
  running: 'Working',
  done: 'Done',
  failed: 'Finished with problems',
  cancelled: 'Stopped',
} as const

/** Follows file jobs, in whichever window it is shown. */
export function useFileJobs(onFinished?: (job: FileJob) => void): FileJob[] {
  const [jobs, setJobs] = useState<FileJob[]>([])
  const finished = useRef<Set<string> | null>(null)
  const notify = useRef(onFinished)
  notify.current = onFinished

  useEffect(() => {
    const update = (next: FileJob[]) => {
      setJobs(next)
      const over = next.filter((job) => job.status !== 'running')
      // Compared with what was already over, not with what was seen running: a
      // quick job can start and end between two updates.
      const before = finished.current
      finished.current = new Set(over.map((job) => job.id))
      if (before) over.filter((job) => !before.has(job.id)).forEach((job) => notify.current?.(job))
    }
    call<FileJob[]>('files:jobs').then(update, () => undefined)
    window.electronAPI.on('file-jobs-changed', update)
    return () => window.electronAPI.off('file-jobs-changed', update)
  }, [])

  return jobs
}

export default function FileJobsList({ jobs }: { jobs: FileJob[] }) {
  if (jobs.length === 0) return null
  return (
    <div className="border-t border-gray-700 max-h-48 overflow-y-auto shrink-0">
      {jobs.map((job) => {
        const share =
          job.bytesTotal > 0
            ? job.bytesDone / job.bytesTotal
            : job.filesTotal > 0
              ? job.filesDone / job.filesTotal
              : 0
        return (
          <div key={job.id} className="px-3 py-1.5 text-xs border-b border-gray-800">
            <div className="flex items-center gap-2">
              <span className="flex-1 truncate text-gray-200">{job.title}</span>
              <span className="text-gray-400 whitespace-nowrap tabular-nums">
                {job.status === 'running'
                  ? [
                      job.filesTotal > 0 && `${job.filesDone} of ${job.filesTotal}`,
                      job.bytesPerSecond > 0 && `${formatSftpBytes(job.bytesPerSecond)}/s`,
                    ]
                      .filter(Boolean)
                      .join(', ') || 'Starting'
                  : STATUS[job.status]}
              </span>
              {job.status === 'running' && (
                <button
                  onClick={() => void call('files:cancel-job', { id: job.id })}
                  title="Stop"
                  className="p-0.5 rounded text-gray-400 hover:bg-gray-700"
                >
                  <XMarkIcon className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            {job.status === 'running' && (
              <>
                <div className="mt-1 h-1 rounded bg-gray-700">
                  <div
                    className="h-1 rounded bg-blue-500"
                    style={{ width: `${Math.min(100, share * 100)}%` }}
                  />
                </div>
                {job.current && (
                  <div className="mt-0.5 text-[11px] text-gray-500 truncate">{job.current}</div>
                )}
              </>
            )}
            {job.errors.slice(0, 5).map((error, index) => (
              <div key={index} className="text-red-300 break-words">
                {error}
              </div>
            ))}
            {job.errors.length > 5 && (
              <div className="text-red-300">and {job.errors.length - 5} more problems</div>
            )}
          </div>
        )
      })}
      {jobs.some((job) => job.status !== 'running') && (
        <button
          onClick={() => void call('files:clear-jobs')}
          className="px-3 py-1 text-[11px] text-gray-400 hover:text-gray-200"
        >
          Clear finished
        </button>
      )}
    </div>
  )
}
