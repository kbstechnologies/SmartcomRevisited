import { useMemo, useState } from 'react'
import { PlusIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { useStore } from '../store/useStore'
import { ENVIRONMENTS, type Environment, type ServerDetails } from '@shared/types'

const inputClass =
  'w-full px-2 py-1.5 rounded bg-gray-800 border border-gray-600 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-blue-500'
const labelClass = 'block text-xs font-medium text-gray-300 mb-1'

const TEXT_FIELDS = [
  ['company', 'Company or customer'],
  ['role', 'Role'],
  ['location', 'Location'],
  ['region', 'Region'],
  ['provider', 'Provider'],
  ['instanceId', 'Instance ID'],
] as const

/** What a server is and whose it is. */
export default function DetailsFields({
  details,
  onChange,
}: {
  details: ServerDetails
  onChange: (details: ServerDetails) => void
}) {
  const profiles = useStore((state) => state.profiles)
  const [newField, setNewField] = useState('')

  /** Values used before, so one customer is not spelled three ways. */
  const known = useMemo(
    () =>
      Object.fromEntries(
        TEXT_FIELDS.map(([key]) => [
          key,
          [...new Set(profiles.map((profile) => profile.details[key]).filter(Boolean))].sort(),
        ])
      ) as Record<string, string[]>,
    [profiles]
  )

  const addField = () => {
    const name = newField.trim()
    if (!name || name in details.fields) return
    onChange({ ...details, fields: { ...details.fields, [name]: '' } })
    setNewField('')
  }

  return (
    <details className="pt-2 border-t border-gray-700">
      <summary className="text-xs font-medium text-gray-300 cursor-pointer">Server details</summary>
      <div className="mt-2 space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label htmlFor="details-environment" className={labelClass}>
              Environment
            </label>
            <select
              id="details-environment"
              value={details.environment ?? ''}
              onChange={(event) =>
                onChange({
                  ...details,
                  environment: (event.target.value || undefined) as Environment | undefined,
                })
              }
              className={inputClass}
            >
              <option value="">Not set</option>
              {ENVIRONMENTS.map((name) => (
                <option key={name} value={name}>
                  {name[0].toUpperCase() + name.slice(1)}
                </option>
              ))}
            </select>
          </div>
          {TEXT_FIELDS.map(([key, label]) => (
            <div key={key}>
              <label htmlFor={`details-${key}`} className={labelClass}>
                {label}
              </label>
              <input
                id={`details-${key}`}
                list={`details-${key}-known`}
                value={details[key] ?? ''}
                onChange={(event) => onChange({ ...details, [key]: event.target.value || undefined })}
                className={inputClass}
              />
              <datalist id={`details-${key}-known`}>
                {known[key].map((value) => (
                  <option key={value} value={value} />
                ))}
              </datalist>
            </div>
          ))}
        </div>

        {details.environment === 'production' && (
          <p className="text-[11px] text-amber-300">
            Commands and service changes on production servers ask for confirmation.
          </p>
        )}

        {Object.entries(details.fields).map(([name, value]) => (
          <div key={name} className="flex items-end gap-2">
            <div className="flex-1">
              <label htmlFor={`field-${name}`} className={labelClass}>
                {name}
              </label>
              <input
                id={`field-${name}`}
                value={value}
                onChange={(event) =>
                  onChange({
                    ...details,
                    fields: { ...details.fields, [name]: event.target.value },
                  })
                }
                className={inputClass}
              />
            </div>
            <button
              type="button"
              aria-label={`Remove ${name}`}
              onClick={() => {
                const fields = { ...details.fields }
                delete fields[name]
                onChange({ ...details, fields })
              }}
              className="p-2 rounded text-gray-400 hover:bg-gray-700"
            >
              <XMarkIcon className="w-4 h-4" />
            </button>
          </div>
        ))}

        <div className="flex gap-2">
          <input
            aria-label="New field name"
            value={newField}
            onChange={(event) => setNewField(event.target.value)}
            onKeyDown={(event) => event.key === 'Enter' && addField()}
            placeholder="Add your own field, such as Rack"
            className={inputClass}
          />
          <button
            type="button"
            onClick={addField}
            disabled={!newField.trim()}
            className="flex items-center gap-1 px-2 text-xs rounded bg-gray-700 border border-gray-600 text-gray-200 hover:bg-gray-600 disabled:opacity-40"
          >
            <PlusIcon className="w-3.5 h-3.5" />
            Add
          </button>
        </div>

        <div>
          <label htmlFor="details-notes" className={labelClass}>
            Notes
          </label>
          <textarea
            id="details-notes"
            rows={4}
            value={details.notes ?? ''}
            onChange={(event) => onChange({ ...details, notes: event.target.value || undefined })}
            placeholder="No passwords here: notes are included in exports and sync."
            className={inputClass}
          />
        </div>
      </div>
    </details>
  )
}
