import { useCallback, useEffect, useState } from 'react'
import { XMarkIcon } from '@heroicons/react/24/outline'
import { clsx } from 'clsx'
import { call, messageOf } from '../../lib/api'
import { describeSchedule, TaskSchema, type Task, type TaskRun, type TaskState } from '@shared/automation'
import { TASK_TEMPLATES } from '@shared/task-templates'
import RunView, { RUN_LABEL } from './RunView'
import { useRun } from './RunCommand'
import TaskForm from './TaskForm'

const button =
  'px-2.5 py-1 text-xs rounded border border-gray-600 text-gray-200 hover:bg-gray-700 disabled:opacity-40'

/** Built by hand rather than parsed: an empty task is not a valid one. */
const blank = (): Task => ({
  ...TaskSchema.parse({ name: 'x', action: { kind: 'commands', steps: [{ command: 'x' }] } }),
  name: '',
  action: {
    kind: 'commands',
    steps: [{ name: '', command: '', timeoutSeconds: 300, continueOnError: false }],
  },
})

export default function AutomationPanel({ onClose }: { onClose: () => void }) {
  const [tasks, setTasks] = useState<TaskState[]>([])
  const [runs, setRuns] = useState<TaskRun[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [editing, setEditing] = useState<Task | null>(null)
  const [runId, setRunId] = useState<string | null>(null)
  const [asking, setAsking] = useState<Record<string, string> | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = useRun(runId)
  const current = tasks.find((item) => item.task.id === selected)

  const load = useCallback(async () => {
    try {
      const [list, history] = await Promise.all([
        call<TaskState[]>('automation:list'),
        call<TaskRun[]>('automation:runs', { taskId: selected ?? undefined }),
      ])
      setTasks(list)
      setRuns(history)
    } catch (reason) {
      setError(messageOf(reason))
    }
  }, [selected])
  useEffect(() => {
    void load()
    window.electronAPI.on('automation-changed', load)
    return () => window.electronAPI.off('automation-changed', load)
  }, [load])

  const start = async (dryRun: boolean, variables?: Record<string, string>) => {
    if (!current) return
    setError(null)
    setAsking(null)
    try {
      const { id } = await call<{ id: string }>('automation:run', {
        taskId: current.task.id,
        dryRun,
        variables,
      })
      setRunId(id)
    } catch (reason) {
      if (messageOf(reason) !== 'Cancelled') setError(messageOf(reason))
    }
  }

  const show = (id: string | null) => {
    setSelected(id)
    setEditing(null)
    setRunId(null)
    setAsking(null)
    setDeleting(false)
    setError(null)
  }

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-6xl h-[90vh] flex flex-col rounded-lg bg-gray-800 border border-gray-700 shadow-xl">
        <div className="flex items-center gap-3 px-4 py-3 border-b border-gray-700">
          <h2 className="text-sm font-medium text-gray-100">Automation</h2>
          <div className="flex-1" />
          <button
            onClick={() => {
              show(null)
              setEditing(blank())
            }}
            className="px-2.5 py-1 text-xs rounded bg-blue-600 text-white hover:bg-blue-500"
          >
            New task
          </button>
          <button onClick={onClose} aria-label="Close" className="p-1 rounded hover:bg-gray-700 text-gray-400">
            <XMarkIcon className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 min-h-0 flex">
          <div className="w-72 shrink-0 border-r border-gray-700 overflow-y-auto p-2 space-y-0.5">
            <button
              onClick={() => show(null)}
              className={clsx(
                'w-full px-2 py-1.5 rounded text-left text-xs text-gray-200',
                !selected && !editing ? 'bg-gray-700' : 'hover:bg-gray-700/50'
              )}
            >
              All recent runs
            </button>
            {tasks.map(({ task, lastRun, running, nextRunAt }) => (
              <button
                key={task.id}
                onClick={() => show(task.id)}
                className={clsx(
                  'w-full px-2 py-1.5 rounded text-left text-xs',
                  selected === task.id ? 'bg-gray-700' : 'hover:bg-gray-700/50'
                )}
              >
                <div className="flex gap-2">
                  <span className="flex-1 truncate text-gray-100">{task.name}</span>
                  <span className={lastRun?.status === 'failed' ? 'text-red-300' : 'text-gray-400'}>
                    {running ? 'Running' : lastRun && RUN_LABEL[lastRun.status]}
                  </span>
                </div>
                <div className="text-gray-400 truncate">
                  {!task.enabled
                    ? 'Turned off'
                    : nextRunAt
                      ? `Next ${new Date(nextRunAt).toLocaleString()}`
                      : task.after
                        ? 'After another task'
                        : describeSchedule(task.schedule)}
                </div>
              </button>
            ))}
          </div>

          <div className="flex-1 min-w-0 overflow-y-auto p-4 space-y-4 text-xs text-gray-200">
            {error && <p className="text-red-300">{error}</p>}
            {editing ? (
              <>
                {!editing.id && !editing.name && (
                  <select
                    aria-label="Start from a template"
                    value=""
                    onChange={(event) => {
                      const template = TASK_TEMPLATES[Number(event.target.value)]
                      setEditing({
                        ...blank(),
                        name: template.name,
                        description: template.description,
                        action: {
                          kind: 'commands',
                          steps: [
                            {
                              name: '',
                              command: template.command,
                              timeoutSeconds: 300,
                              continueOnError: false,
                            },
                          ],
                        },
                        variables: (template.variables ?? []).map((item) => ({ ...item, secret: false })),
                      })
                    }}
                    className="px-2 py-1 rounded bg-gray-900 border border-gray-600"
                  >
                    <option value="" disabled>
                      Start from a template…
                    </option>
                    {TASK_TEMPLATES.map((template, index) => (
                      <option key={template.name} value={index}>
                        {template.name}
                      </option>
                    ))}
                  </select>
                )}
                <TaskForm
                  key={`${editing.id} ${editing.name}`}
                  initial={editing}
                  tasks={tasks}
                  onCancel={() => setEditing(null)}
                  onSaved={(task) => show(task.id)}
                />
              </>
            ) : (
              <>
                {current && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm text-gray-100">{current.task.name}</h3>
                      <span className="flex-1" />
                      <button
                        disabled={current.running}
                        onClick={() =>
                          current.task.variables.length > 0
                            ? setAsking(
                                Object.fromEntries(current.task.variables.map((v) => [v.name, v.value]))
                              )
                            : void start(false)
                        }
                        className="px-2.5 py-1 rounded bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-40"
                      >
                        Run now
                      </button>
                      <button onClick={() => void start(true)} className={button}>
                        Dry run
                      </button>
                      <button onClick={() => setEditing(current.task)} className={button}>
                        Edit
                      </button>
                      <button
                        onClick={() =>
                          setEditing({ ...current.task, id: undefined, name: `${current.task.name} copy` })
                        }
                        className={button}
                      >
                        Duplicate
                      </button>
                      <button
                        onClick={() =>
                          void call('automation:save', {
                            ...current.task,
                            enabled: !current.task.enabled,
                          }).catch((reason) => setError(messageOf(reason)))
                        }
                        className={button}
                      >
                        {current.task.enabled ? 'Turn off' : 'Turn on'}
                      </button>
                      {deleting ? (
                        <button
                          onClick={() =>
                            void call('automation:delete', { id: current.task.id }).then(
                              () => show(null),
                              (reason) => setError(messageOf(reason))
                            )
                          }
                          className="px-2.5 py-1 rounded bg-red-700 text-white hover:bg-red-600"
                        >
                          Delete this task
                        </button>
                      ) : (
                        <button onClick={() => setDeleting(true)} className={button}>
                          Delete…
                        </button>
                      )}
                    </div>
                    {current.task.description && (
                      <p className="text-gray-400">{current.task.description}</p>
                    )}
                    {asking && (
                      <form
                        onSubmit={(event) => {
                          event.preventDefault()
                          void start(false, asking)
                        }}
                        className="rounded border border-gray-700 p-3 space-y-2"
                      >
                        {current.task.variables.map((variable, index) => (
                          <label key={variable.name} className="flex items-center gap-3">
                            <span className="w-48">{variable.label || variable.name}</span>
                            <input
                              autoFocus={index === 0}
                              type={variable.secret ? 'password' : 'text'}
                              value={asking[variable.name]}
                              onChange={(event) =>
                                setAsking({ ...asking, [variable.name]: event.target.value })
                              }
                              className="flex-1 px-2 py-1 rounded bg-gray-900 border border-gray-600"
                            />
                          </label>
                        ))}
                        <div className="flex gap-2">
                          <button className="px-2.5 py-1 rounded bg-blue-600 text-white hover:bg-blue-500">
                            Run
                          </button>
                          <button type="button" onClick={() => setAsking(null)} className={button}>
                            Cancel
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                )}
                {run ? (
                  <>
                    <button onClick={() => setRunId(null)} className={button}>
                      Back to all runs
                    </button>
                    <RunView run={run} />
                  </>
                ) : (
                  <table className="w-full">
                    <tbody>
                      {runs.map((item) => (
                        <tr
                          key={item.id}
                          onClick={() => setRunId(item.id)}
                          className="border-t border-gray-700/60 cursor-pointer hover:bg-gray-700/40"
                        >
                          <td className="py-1.5 pr-3 text-gray-400 whitespace-nowrap">
                            {new Date(item.startedAt).toLocaleString()}
                          </td>
                          <td className="pr-3">
                            <button className="text-left hover:underline">{item.taskName}</button>
                          </td>
                          <td className="pr-3 text-gray-400">
                            {item.servers.length > 0 &&
                              `${item.servers.length} server${item.servers.length === 1 ? '' : 's'}`}
                          </td>
                          <td className={item.status === 'failed' ? 'text-red-300' : 'text-gray-300'}>
                            {item.dryRun && 'Dry run: '}
                            {RUN_LABEL[item.status]}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {!run && runs.length === 0 && (
                  <p className="py-8 text-center text-gray-400">
                    {current ? 'This task has not run yet.' : 'Nothing has run yet. Make a task to begin.'}
                  </p>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
