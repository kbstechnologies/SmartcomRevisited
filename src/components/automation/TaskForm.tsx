import { useEffect, useState } from 'react'
import { TrashIcon } from '@heroicons/react/24/outline'
import { useStore } from '../../store/useStore'
import { call, messageOf } from '../../lib/api'
import { groupTree } from '../../lib/groupTree'
import type { FolderSync } from '@shared/files'
import { TaskSchema, type SavedTask, type Task, type TaskState } from '@shared/automation'

const input =
  'px-2 py-1 rounded bg-gray-900 border border-gray-600 text-xs text-gray-100 focus:outline-none focus:ring-1 focus:ring-blue-500'
const button = 'px-2.5 py-1 text-xs rounded border border-gray-600 text-gray-200 hover:bg-gray-700'

type Editable = Task

/** Daily and weekly are cron underneath; people should not have to know. */
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function ScheduleFields({
  value,
  onChange,
}: {
  value: Task['schedule']
  onChange: (schedule: Task['schedule']) => void
}) {
  const daily =
    value.kind === 'cron' ? /^(\d+) (\d+) \* \* (\*|[\d,]+|1-5)$/.exec(value.expression) : null
  const [custom, setCustom] = useState(value.kind === 'cron' && !daily)
  const kind = value.kind === 'cron' ? (custom || !daily ? 'cron' : 'daily') : value.kind
  const days = !daily || daily[3] === '*' ? [] : daily[3] === '1-5' ? [1, 2, 3, 4, 5] : daily[3].split(',').map(Number)
  const time = daily ? `${daily[2].padStart(2, '0')}:${daily[1].padStart(2, '0')}` : '02:00'
  const setDaily = (at: string, on: number[]) => {
    const [hour, minute] = at.split(':').map(Number)
    onChange({
      kind: 'cron',
      expression: `${minute || 0} ${hour || 0} * * ${on.length === 0 || on.length === 7 ? '*' : [...on].sort().join(',')}`,
    })
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        aria-label="When"
        value={kind}
        onChange={(event) => {
          const next = event.target.value
          setCustom(next === 'cron')
          if (next === 'none') onChange({ kind: 'none' })
          else if (next === 'interval') onChange({ kind: 'interval', minutes: 60 })
          else if (next === 'daily') setDaily('02:00', [])
          else if (next === 'cron') onChange({ kind: 'cron', expression: '0 2 * * *' })
          else onChange({ kind: 'once', at: new Date(Date.now() + 3600_000).toISOString() })
        }}
        className={input}
      >
        <option value="none">Only by hand</option>
        <option value="interval">Every so many minutes</option>
        <option value="daily">At a time of day</option>
        <option value="once">Once</option>
        <option value="cron">Cron expression</option>
      </select>
      {value.kind === 'interval' && (
        <input
          type="number"
          min={1}
          aria-label="Minutes"
          value={value.minutes}
          onChange={(event) => onChange({ kind: 'interval', minutes: Number(event.target.value) })}
          className={`${input} w-24`}
        />
      )}
      {kind === 'daily' && (
        <>
          <input
            type="time"
            aria-label="Time"
            value={time}
            onChange={(event) => setDaily(event.target.value, days)}
            className={input}
          />
          {DAYS.map((name, day) => (
            <label key={name} className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={days.length === 0 || days.includes(day)}
                onChange={() => {
                  const all = days.length === 0 ? [0, 1, 2, 3, 4, 5, 6] : days
                  setDaily(time, all.includes(day) ? all.filter((d) => d !== day) : [...all, day])
                }}
              />
              {name}
            </label>
          ))}
        </>
      )}
      {kind === 'cron' && value.kind === 'cron' && (
        <input
          aria-label="Cron expression"
          value={value.expression}
          onChange={(event) => onChange({ kind: 'cron', expression: event.target.value })}
          className={`${input} font-mono w-48`}
        />
      )}
      {value.kind === 'once' && (
        <input
          type="datetime-local"
          aria-label="Date and time"
          value={new Date(Date.parse(value.at) - new Date(value.at).getTimezoneOffset() * 60_000)
            .toISOString()
            .slice(0, 16)}
          onChange={(event) =>
            event.target.value &&
            onChange({ kind: 'once', at: new Date(event.target.value).toISOString() })
          }
          className={input}
        />
      )}
    </div>
  )
}

export default function TaskForm({
  initial,
  tasks,
  onSaved,
  onCancel,
}: {
  initial: Task
  tasks: TaskState[]
  onSaved: (task: SavedTask) => void
  onCancel: () => void
}) {
  const profiles = useStore((state) => state.profiles).filter((p) => p.transport === 'ssh')
  const groups = useStore((state) => state.connectionGroups)
  const [task, setTask] = useState<Editable>(initial)
  const [syncs, setSyncs] = useState<FolderSync[]>([])
  const [find, setFind] = useState('')
  const [tags, setTags] = useState(initial.targets.tags.join(', '))
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    call<FolderSync[]>('files:syncs').then(setSyncs, () => undefined)
    void useStore.getState().loadConnectionGroups()
  }, [])

  const change = (next: Partial<Task>) => setTask((current) => ({ ...current, ...next }))
  const { action, targets } = task
  const toggle = (list: string[], id: string) =>
    list.includes(id) ? list.filter((item) => item !== id) : [...list, id]
  const unattended = task.schedule.kind !== 'none' || task.after !== null

  const save = async () => {
    setError(null)
    const parsed = TaskSchema.safeParse({
      ...task,
      targets: { ...targets, tags: tags.split(',').map((tag) => tag.trim()).filter(Boolean) },
    })
    if (!parsed.success) {
      setError(parsed.error.issues[0].message)
      return
    }
    try {
      onSaved(await call<SavedTask>('automation:save', parsed.data))
    } catch (reason) {
      setError(messageOf(reason))
    }
  }

  const number = (name: 'concurrency' | 'retries' | 'retryDelaySeconds' | 'stopAfterFailures', label: string) => (
    <label className="flex items-center justify-between gap-3">
      {label}
      <input
        type="number"
        min={0}
        value={task[name]}
        onChange={(event) => change({ [name]: Number(event.target.value) })}
        className={`${input} w-20`}
      />
    </label>
  )

  return (
    <div className="space-y-5 text-xs text-gray-200">
      <div className="space-y-2">
        <input
          autoFocus
          aria-label="Task name"
          placeholder="Task name"
          value={task.name}
          onChange={(event) => change({ name: event.target.value })}
          className={`${input} w-full !text-sm`}
        />
        <input
          aria-label="Description"
          placeholder="What it is for (optional)"
          value={task.description}
          onChange={(event) => change({ description: event.target.value })}
          className={`${input} w-full`}
        />
        <select
          aria-label="Kind of task"
          value={action.kind}
          onChange={(event) =>
            change({
              action:
                event.target.value === 'sync'
                  ? { kind: 'sync', syncId: syncs[0]?.id ?? '' }
                  : {
                      kind: 'commands',
                      steps: [{ name: '', command: '', timeoutSeconds: 300, continueOnError: false }],
                    },
            })
          }
          className={input}
        >
          <option value="commands">Run commands on servers</option>
          <option value="sync">Run a saved folder sync</option>
        </select>
      </div>

      {action.kind === 'sync' ? (
        syncs.length === 0 ? (
          <p className="text-amber-200">Save a folder sync first, under Compare and sync folders.</p>
        ) : (
          <select
            aria-label="Folder sync"
            value={action.syncId}
            onChange={(event) => change({ action: { kind: 'sync', syncId: event.target.value } })}
            className={input}
          >
            {syncs.map((sync) => (
              <option key={sync.id} value={sync.id}>
                {sync.name}
              </option>
            ))}
          </select>
        )
      ) : (
        <>
          <div className="space-y-3">
            {action.steps.map((step, index) => {
              const set = (next: Partial<typeof step>) =>
                change({
                  action: {
                    ...action,
                    steps: action.steps.map((item, i) => (i === index ? { ...item, ...next } : item)),
                  },
                })
              return (
                <div key={index} className="rounded border border-gray-700 p-2 space-y-2">
                  <div className="flex flex-wrap items-center gap-3">
                    <input
                      aria-label={`Name of step ${index + 1}`}
                      placeholder={`Step ${index + 1}`}
                      value={step.name}
                      onChange={(event) => set({ name: event.target.value })}
                      className={`${input} flex-1`}
                    />
                    <label className="flex items-center gap-1.5">
                      Give up after
                      <input
                        type="number"
                        min={1}
                        value={step.timeoutSeconds}
                        onChange={(event) => set({ timeoutSeconds: Number(event.target.value) })}
                        className={`${input} w-20`}
                      />
                      s
                    </label>
                    <label className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={step.continueOnError}
                        onChange={(event) => set({ continueOnError: event.target.checked })}
                      />
                      Go on if it fails
                    </label>
                    {action.steps.length > 1 && (
                      <button
                        onClick={() =>
                          change({ action: { ...action, steps: action.steps.filter((_s, i) => i !== index) } })
                        }
                        title="Remove this step"
                        className="p-1 rounded text-gray-400 hover:bg-gray-700"
                      >
                        <TrashIcon className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  <textarea
                    aria-label={`Commands of step ${index + 1}`}
                    value={step.command}
                    onChange={(event) => set({ command: event.target.value })}
                    rows={Math.min(12, Math.max(3, step.command.split('\n').length))}
                    spellCheck={false}
                    placeholder="Shell commands. They run on each server, not on this computer."
                    className="w-full rounded bg-gray-950 border border-gray-600 p-2 font-mono text-xs"
                  />
                </div>
              )
            })}
            <button
              onClick={() =>
                change({
                  action: {
                    ...action,
                    steps: [
                      ...action.steps,
                      { name: '', command: '', timeoutSeconds: 300, continueOnError: false },
                    ],
                  },
                })
              }
              className={button}
            >
              Add a step
            </button>
          </div>

          <div className="space-y-2">
            <p className="text-gray-400">
              Variables are used as <code>&quot;$NAME&quot;</code>. Every task also has{' '}
              <code>$SMARTCOM_SERVER</code> and <code>$SMARTCOM_HOST</code>.
            </p>
            {task.variables.map((variable, index) => {
              const set = (next: Partial<typeof variable>) =>
                change({
                  variables: task.variables.map((item, i) => (i === index ? { ...item, ...next } : item)),
                })
              return (
                <div key={index} className="flex flex-wrap items-center gap-2">
                  <input
                    aria-label="Variable name"
                    placeholder="NAME"
                    value={variable.name}
                    onChange={(event) =>
                      set({ name: event.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_') })
                    }
                    className={`${input} font-mono w-32`}
                  />
                  <input
                    aria-label="Variable label"
                    placeholder="What to enter"
                    value={variable.label}
                    onChange={(event) => set({ label: event.target.value })}
                    className={`${input} w-40`}
                  />
                  <input
                    aria-label="Usual value"
                    placeholder={variable.secret ? 'Asked for at each run' : 'Usual value'}
                    disabled={variable.secret}
                    value={variable.value}
                    onChange={(event) => set({ value: event.target.value })}
                    className={`${input} flex-1 disabled:opacity-50`}
                  />
                  <label className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={variable.secret}
                      onChange={(event) => set({ secret: event.target.checked, value: '' })}
                    />
                    Secret
                  </label>
                  <button
                    onClick={() => change({ variables: task.variables.filter((_v, i) => i !== index) })}
                    title="Remove this variable"
                    className="p-1 rounded text-gray-400 hover:bg-gray-700"
                  >
                    <TrashIcon className="w-3.5 h-3.5" />
                  </button>
                </div>
              )
            })}
            <button
              onClick={() =>
                change({
                  variables: [...task.variables, { name: '', label: '', value: '', secret: false }],
                })
              }
              className={button}
            >
              Add a variable
            </button>
          </div>

          <fieldset className="space-y-2">
            <legend className="text-gray-300 pb-1">Servers</legend>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <input
                  type="search"
                  aria-label="Find servers"
                  placeholder="Find servers"
                  value={find}
                  onChange={(event) => setFind(event.target.value)}
                  className={`${input} w-full mb-1`}
                />
                <div className="h-36 overflow-y-auto rounded border border-gray-700 p-1">
                  {profiles
                    .filter((profile) =>
                      `${profile.name} ${profile.host}`.toLowerCase().includes(find.toLowerCase())
                    )
                    .map((profile) => (
                      <label key={profile.id} className="flex items-center gap-2 px-1 py-0.5">
                        <input
                          type="checkbox"
                          checked={targets.profileIds.includes(profile.id!)}
                          onChange={() =>
                            change({
                              targets: { ...targets, profileIds: toggle(targets.profileIds, profile.id!) },
                            })
                          }
                        />
                        <span className="truncate">{profile.name}</span>
                        {profile.details.environment === 'production' && (
                          <span className="text-[10px] text-red-300">Production</span>
                        )}
                      </label>
                    ))}
                </div>
              </div>
              <div>
                <input
                  aria-label="Tags"
                  placeholder="Every server with these tags"
                  value={tags}
                  onChange={(event) => setTags(event.target.value)}
                  className={`${input} w-full mb-1`}
                />
                <div className="h-36 overflow-y-auto rounded border border-gray-700 p-1">
                  {groups.length === 0 && <p className="p-1 text-gray-400">No groups yet.</p>}
                  {groupTree(groups).map(({ group, depth }) => (
                    <label
                      key={group.id}
                      className="flex items-center gap-2 px-1 py-0.5"
                      style={{ paddingLeft: 4 + depth * 14 }}
                    >
                      <input
                        type="checkbox"
                        checked={targets.groupIds.includes(group.id!)}
                        onChange={() =>
                          change({
                            targets: { ...targets, groupIds: toggle(targets.groupIds, group.id!) },
                          })
                        }
                      />
                      <span className="truncate">{group.name}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>
          </fieldset>
        </>
      )}

      <fieldset className="space-y-2">
        <legend className="text-gray-300 pb-1">When</legend>
        <ScheduleFields value={task.schedule} onChange={(schedule) => change({ schedule })} />
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="After another task"
            value={task.after?.taskId ?? ''}
            onChange={(event) =>
              change({
                after: event.target.value
                  ? { taskId: event.target.value, when: task.after?.when ?? 'success' }
                  : null,
              })
            }
            className={input}
          >
            <option value="">Not after another task</option>
            {tasks
              .filter((item) => item.task.id !== task.id)
              .map((item) => (
                <option key={item.task.id} value={item.task.id}>
                  After {item.task.name}
                </option>
              ))}
          </select>
          {task.after && (
            <select
              aria-label="After it"
              value={task.after.when}
              onChange={(event) =>
                change({ after: { ...task.after!, when: event.target.value as 'success' | 'finish' } })
              }
              className={input}
            >
              <option value="success">if it succeeded</option>
              <option value="finish">whether or not it succeeded</option>
            </select>
          )}
        </div>
        {unattended && (
          <>
            <p className="text-gray-400">Schedules run while SmartCOM is open on this computer.</p>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={task.catchUp}
                onChange={(event) => change({ catchUp: event.target.checked })}
              />
              If SmartCOM was closed at that time, run it when it next opens
            </label>
          </>
        )}
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={task.allowProduction}
            onChange={(event) => change({ allowProduction: event.target.checked })}
          />
          May change production servers with nobody watching
        </label>
      </fieldset>

      <div className="grid grid-cols-2 gap-x-8 gap-y-2 max-w-xl">
        {number('concurrency', 'Servers at once')}
        {number('stopAfterFailures', 'Stop after this many fail (0: never)')}
        {number('retries', 'Tries again')}
        {number('retryDelaySeconds', 'Seconds between tries')}
        <label className="flex items-center justify-between gap-3">
          Notify me
          <select
            value={task.notify}
            onChange={(event) => change({ notify: event.target.value as Task['notify'] })}
            className={input}
          >
            <option value="failure">if it fails</option>
            <option value="always">every time</option>
            <option value="never">never</option>
          </select>
        </label>
      </div>

      {error && <p className="text-red-300">{error}</p>}
      <div className="flex gap-2">
        <button
          onClick={() => void save()}
          className="px-3 py-1.5 rounded bg-blue-600 text-white hover:bg-blue-500"
        >
          Save task
        </button>
        <button onClick={onCancel} className={button}>
          Cancel
        </button>
      </div>
    </div>
  )
}
