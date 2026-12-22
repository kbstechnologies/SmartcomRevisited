import { useEffect, useState } from 'react'
import { ArrowDownIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { useStore } from '../store/useStore'
import { call, messageOf } from '../lib/api'
import type { AwsProfileSummary } from '@shared/aws'
import { MAX_JUMP_HOSTS, type Profile, type Route } from '@shared/types'

const inputClass =
  'w-full px-2 py-1.5 rounded bg-gray-800 border border-gray-600 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-blue-500'
const labelClass = 'block text-xs font-medium text-gray-300 mb-1'

/** How to reach the host: straight there, through others, or through AWS. */
export default function RouteFields({
  route,
  profileId,
  onChange,
}: {
  route: Route | undefined
  profileId?: string
  onChange: (route: Route | undefined) => void
}) {
  const profiles = useStore((state) => state.profiles)
  const [awsProfiles, setAwsProfiles] = useState<AwsProfileSummary[]>([])
  const [problem, setProblem] = useState<string | null>(null)
  const kind = route?.kind ?? 'direct'

  useEffect(() => {
    if (kind !== 'ssm') return
    call<AwsProfileSummary[]>('aws:profiles').then(setAwsProfiles, (error) =>
      setProblem(messageOf(error))
    )
  }, [kind])

  const candidates = profiles.filter(
    (profile: Profile) => profile.transport === 'ssh' && profile.id !== profileId
  )

  const choose = (next: string) => {
    if (next === 'direct') onChange(undefined)
    if (next === 'jump') onChange({ kind: 'jump', hops: [] })
    if (next === 'ssm') onChange({ kind: 'ssm', awsProfile: '', region: '', instanceId: '' })
  }

  return (
    <div className="space-y-2">
      <div>
        <label htmlFor="route-kind" className={labelClass}>
          Reach it
        </label>
        <select
          id="route-kind"
          value={kind}
          onChange={(event) => choose(event.target.value)}
          className={inputClass}
        >
          <option value="direct">Directly</option>
          <option value="jump">Through a jump host</option>
          <option value="ssm">Through AWS Session Manager</option>
          {kind === 'unsupported' && (
            <option value="unsupported">Made by a newer version — choose again</option>
          )}
        </select>
      </div>

      {route?.kind === 'jump' && (
        <div className="space-y-1.5">
          {route.hops.map((hop, index) => (
            <div key={hop} className="flex items-center gap-2 text-sm text-gray-200">
              <ArrowDownIcon className="w-3.5 h-3.5 text-gray-500" />
              <span className="flex-1 truncate">
                {profiles.find((profile) => profile.id === hop)?.name ?? (
                  <span className="text-amber-300">A deleted connection</span>
                )}
              </span>
              <button
                type="button"
                aria-label="Remove this jump host"
                onClick={() =>
                  onChange({ ...route, hops: route.hops.filter((_, at) => at !== index) })
                }
                className="p-1 rounded text-gray-400 hover:bg-gray-700"
              >
                <XMarkIcon className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
          {route.hops.length < MAX_JUMP_HOSTS && (
            <select
              aria-label="Add a jump host"
              value=""
              onChange={(event) =>
                event.target.value &&
                onChange({ ...route, hops: [...route.hops, event.target.value] })
              }
              className={inputClass}
            >
              <option value="">
                {candidates.length === 0
                  ? 'Save the jump host as a connection first'
                  : route.hops.length === 0
                    ? 'Choose a jump host…'
                    : 'Then through…'}
              </option>
              {candidates
                .filter((profile) => !route.hops.includes(profile.id!))
                .map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}
                  </option>
                ))}
            </select>
          )}
          <p className="text-[11px] text-gray-500">
            Each jump host signs in with its own saved details.
          </p>
        </div>
      )}

      {route?.kind === 'ssm' && (
        <>
          <div>
            <label htmlFor="route-instance" className={labelClass}>
              Instance ID
            </label>
            <input
              id="route-instance"
              value={route.instanceId}
              onChange={(event) => onChange({ ...route, instanceId: event.target.value.trim() })}
              placeholder="i-0123456789abcdef0"
              className={`${inputClass} font-mono`}
            />
          </div>
          <div className="flex gap-2">
            <div className="flex-1">
              <label htmlFor="route-aws-profile" className={labelClass}>
                AWS profile
              </label>
              <select
                id="route-aws-profile"
                value={route.awsProfile}
                onChange={(event) => {
                  const found = awsProfiles.find((item) => item.name === event.target.value)
                  onChange({
                    ...route,
                    awsProfile: event.target.value,
                    region: route.region || found?.region || '',
                  })
                }}
                className={inputClass}
              >
                <option value="">Choose…</option>
                {route.awsProfile && !awsProfiles.some((p) => p.name === route.awsProfile) && (
                  <option value={route.awsProfile}>{route.awsProfile} (not on this computer)</option>
                )}
                {awsProfiles.map((item) => (
                  <option key={item.name} value={item.name}>
                    {item.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="w-40">
              <label htmlFor="route-region" className={labelClass}>
                Region
              </label>
              <input
                id="route-region"
                value={route.region}
                onChange={(event) => onChange({ ...route, region: event.target.value.trim() })}
                placeholder="us-east-1"
                className={inputClass}
              />
            </div>
          </div>
          <p className="text-[11px] text-gray-500">
            {problem ??
              'You are signed in to AWS when needed. The server still checks the username and key below.'}
          </p>
        </>
      )}
    </div>
  )
}
