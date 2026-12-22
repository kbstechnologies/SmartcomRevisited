import { useCallback, useEffect, useMemo, useState } from 'react'
import { clsx } from 'clsx'
import { XMarkIcon } from '@heroicons/react/24/outline'
import { useStore } from '../store/useStore'
import { call, messageOf } from '../lib/api'
import type { AwsInstance, AwsManagedProfile, AwsProfileSummary } from '@shared/aws'

const inputClass =
  'w-full px-2 py-1.5 rounded bg-gray-800 border border-gray-600 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-blue-500'
const labelClass = 'block text-xs font-medium text-gray-300 mb-1'
const buttonClass =
  'px-2 py-1 text-xs rounded bg-gray-700 border border-gray-600 text-gray-200 hover:bg-gray-600 disabled:opacity-40'
const primaryClass =
  'px-3 py-1.5 text-sm rounded bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-40'

const REGIONS_KEY = 'smartcom.awsRegions'

const STATE_TEXT = { valid: 'Signed in', expired: 'Expired', missing: 'Not signed in' } as const
const STATE_COLOR = {
  valid: 'bg-green-500',
  expired: 'bg-amber-400',
  missing: 'bg-gray-500',
} as const

function statusText(profile: AwsProfileSummary): string {
  if (profile.kind !== 'sso' && profile.state === 'valid') return 'Ready'
  const until =
    profile.state === 'valid' && profile.expiresAt
      ? ` until ${new Date(profile.expiresAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`
      : ''
  return STATE_TEXT[profile.state] + until
}

/** AWS accounts, their sign-in state, and the servers in them. */
export default function AwsPanel({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<'accounts' | 'servers'>('accounts')
  const [profiles, setProfiles] = useState<AwsProfileSummary[]>([])
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      setProfiles(await call<AwsProfileSummary[]>('aws:profiles'))
    } catch (reason) {
      setError(messageOf(reason))
    }
  }, [])
  useEffect(() => void refresh(), [refresh])

  const act = async (label: string, work: () => Promise<string | void>) => {
    setBusy(label)
    setError(null)
    setNotice(null)
    try {
      setNotice((await work()) ?? null)
    } catch (reason) {
      setError(messageOf(reason))
    } finally {
      setBusy(null)
      void refresh()
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-3xl h-[85vh] flex flex-col rounded-lg bg-gray-800 border border-gray-700 shadow-xl">
        <div className="flex items-center gap-4 px-4 py-3 border-b border-gray-700">
          <h2 className="text-sm font-medium text-gray-100">AWS</h2>
          <div className="flex rounded overflow-hidden border border-gray-600">
            {(['accounts', 'servers'] as const).map((name) => (
              <button
                key={name}
                onClick={() => setTab(name)}
                aria-pressed={tab === name}
                className={clsx(
                  'px-3 py-1 text-xs',
                  tab === name ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-300'
                )}
              >
                {name === 'accounts' ? 'Accounts' : 'Find servers'}
              </button>
            ))}
          </div>
          <div className="flex-1" />
          <button
            onClick={onClose}
            aria-label="Close"
            className="p-1 rounded hover:bg-gray-700 text-gray-400"
          >
            <XMarkIcon className="w-4 h-4" />
          </button>
        </div>

        {tab === 'accounts' ? (
          <div className="flex-1 overflow-y-auto">
            {profiles.map((profile) => (
              <div
                key={profile.name}
                className="flex items-center gap-3 px-4 py-2.5 border-b border-gray-700/50"
              >
                <span className={clsx('w-2 h-2 rounded-full', STATE_COLOR[profile.state])} />
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-gray-100 truncate">{profile.name}</div>
                  <div className="text-xs text-gray-500 truncate">
                    {[
                      statusText(profile),
                      profile.accountId,
                      profile.roleName,
                      profile.region,
                      profile.source === 'file' && 'from ~/.aws',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                </div>
                <button
                  disabled={busy !== null}
                  onClick={() =>
                    void act(profile.name, async () => {
                      const who = await call<{ accountId: string; arn: string }>('aws:sign-in', {
                        name: profile.name,
                      })
                      return `${profile.name} works: ${who.arn}`
                    })
                  }
                  className={buttonClass}
                >
                  {busy === profile.name
                    ? 'Checking…'
                    : profile.state === 'valid'
                      ? 'Test'
                      : 'Sign in'}
                </button>
                {profile.kind === 'sso' && profile.state === 'valid' && (
                  <button
                    disabled={busy !== null}
                    onClick={() =>
                      void act(profile.name, async () => {
                        await call('aws:sign-out', { name: profile.name })
                      })
                    }
                    className={buttonClass}
                  >
                    Sign out
                  </button>
                )}
                {profile.source === 'smartcom' && (
                  <button
                    disabled={busy !== null}
                    onClick={() =>
                      void act(profile.name, async () => {
                        await call('aws:delete-profile', { name: profile.name })
                        return `Removed ${profile.name}. Connections that used it need another profile.`
                      })
                    }
                    className={buttonClass}
                  >
                    Remove
                  </button>
                )}
              </div>
            ))}
            {profiles.length === 0 && !adding && (
              <p className="px-4 py-8 text-center text-sm text-gray-500">
                No AWS accounts yet. Profiles in ~/.aws appear here on their own.
              </p>
            )}
            <div className="p-4">
              {adding ? (
                <AddAccount
                  profiles={profiles}
                  onDone={(message) => {
                    setAdding(false)
                    if (message) setNotice(message)
                    void refresh()
                  }}
                />
              ) : (
                <button onClick={() => setAdding(true)} className={primaryClass}>
                  Add an account
                </button>
              )}
            </div>
          </div>
        ) : (
          <FindServers
            profiles={profiles}
            busy={busy !== null}
            act={act}
            onOpenAccounts={() => setTab('accounts')}
          />
        )}

        {notice && <p className="px-4 py-2 border-t border-gray-700 text-xs text-green-300">{notice}</p>}
        {error && <p className="px-4 py-2 border-t border-gray-700 text-xs text-red-300">{error}</p>}
      </div>
    </div>
  )
}

interface SsoRole {
  accountId: string
  accountName: string
  roleName: string
}

function AddAccount({
  profiles,
  onDone,
}: {
  profiles: AwsProfileSummary[]
  onDone: (message?: string) => void
}) {
  const taken = profiles.map((profile) => profile.name)
  const [kind, setKind] = useState<'sso' | 'keys' | 'organization'>('sso')
  const [source, setSource] = useState(profiles[0]?.name ?? '')
  const [roleName, setRoleName] = useState('OrganizationAccountAccessRole')
  const [accounts, setAccounts] = useState<Array<{ accountId: string; name: string }> | null>(null)
  const [startUrl, setStartUrl] = useState('')
  const [ssoRegion, setSsoRegion] = useState('us-east-1')
  const [region, setRegion] = useState('us-east-1')
  const [roles, setRoles] = useState<SsoRole[] | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [name, setName] = useState('')
  const [accessKeyId, setAccessKeyId] = useState('')
  const [secretAccessKey, setSecretAccessKey] = useState('')
  const [roleArn, setRoleArn] = useState('')
  const [mfaSerial, setMfaSerial] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const keyOf = (role: SsoRole) => `${role.accountId} ${role.roleName}`

  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (reason) {
      setError(messageOf(reason))
    } finally {
      setBusy(false)
    }
  }

  const save = (profile: AwsManagedProfile, keys?: object) =>
    call('aws:save-profile', { profile, keys })

  const saveRoles = () =>
    run(async () => {
      const names = new Set(taken)
      for (const role of roles!.filter((item) => chosen.has(keyOf(item)))) {
        const base = `${role.accountName} ${role.roleName}`
        let unique = base
        for (let n = 2; names.has(unique); n++) unique = `${base} ${n}`
        names.add(unique)
        await save({
          kind: 'sso',
          name: unique,
          startUrl,
          ssoRegion,
          accountId: role.accountId,
          roleName: role.roleName,
          region,
        })
      }
      onDone(`Added ${chosen.size}. Use Find servers to add what is in them.`)
    })

  const saveAccounts = () =>
    run(async () => {
      const names = new Set(taken)
      const partition = region.startsWith('cn-')
        ? 'aws-cn'
        : region.startsWith('us-gov-')
          ? 'aws-us-gov'
          : 'aws'
      for (const account of accounts!.filter((item) => chosen.has(item.accountId))) {
        const unique = names.has(account.name) ? `${account.name} ${account.accountId}` : account.name
        names.add(unique)
        await save({
          kind: 'role',
          name: unique,
          region,
          sourceProfile: source,
          roleArn: `arn:${partition}:iam::${account.accountId}:role/${roleName.trim()}`,
        })
      }
      onDone(`Added ${chosen.size}. Use Find servers to add what is in them.`)
    })

  const saveKeys = () =>
    run(async () => {
      await save(
        {
          kind: 'keys',
          name,
          region,
          roleArn: roleArn.trim() || undefined,
          mfaSerial: mfaSerial.trim() || undefined,
        },
        { accessKeyId, secretAccessKey }
      )
      onDone(`Added ${name}. The key is in your system keychain.`)
    })

  const text = (
    id: string,
    label: string,
    value: string,
    set: (value: string) => void,
    placeholder = '',
    type = 'text'
  ) => (
    <div>
      <label htmlFor={`aws-${id}`} className={labelClass}>
        {label}
      </label>
      <input
        id={`aws-${id}`}
        type={type}
        value={value}
        onChange={(event) => set(event.target.value)}
        placeholder={placeholder}
        className={inputClass}
      />
    </div>
  )

  return (
    <div className="rounded border border-gray-700 p-3 space-y-3">
      <select
        aria-label="How you sign in"
        value={kind}
        onChange={(event) => setKind(event.target.value as typeof kind)}
        className={inputClass}
      >
        <option value="sso">IAM Identity Center (SSO)</option>
        <option value="keys">Access key</option>
        {profiles.length > 0 && (
          <option value="organization">Other accounts in an organization</option>
        )}
      </select>

      {kind === 'sso' ? (
        <>
          {text('start', 'Start URL', startUrl, setStartUrl, 'https://example.awsapps.com/start')}
          <div className="grid grid-cols-2 gap-2">
            {text('sso-region', 'Identity Center region', ssoRegion, setSsoRegion)}
            {text('region', 'Default region for servers', region, setRegion)}
          </div>
          {roles && (
            <div className="max-h-56 overflow-y-auto rounded border border-gray-700">
              {roles.map((role) => (
                <label
                  key={keyOf(role)}
                  className="flex items-center gap-2 px-3 py-1.5 text-xs text-gray-200 hover:bg-gray-700/50"
                >
                  <input
                    type="checkbox"
                    checked={chosen.has(keyOf(role))}
                    onChange={() => {
                      const next = new Set(chosen)
                      if (!next.delete(keyOf(role))) next.add(keyOf(role))
                      setChosen(next)
                    }}
                  />
                  <span className="flex-1">{role.accountName}</span>
                  <span className="text-gray-400">{role.roleName}</span>
                </label>
              ))}
              {roles.length === 0 && (
                <p className="p-3 text-xs text-gray-400">You have no roles in any account there.</p>
              )}
            </div>
          )}
        </>
      ) : kind === 'organization' ? (
        <>
          <p className="text-xs text-gray-400">
            Lists the organization from an account that may see it, then reaches each account through
            a role of the same name.
          </p>
          <div className="grid grid-cols-3 gap-2">
            <div>
              <label htmlFor="aws-source" className={labelClass}>
                List them from
              </label>
              <select
                id="aws-source"
                value={source}
                onChange={(event) => {
                  setSource(event.target.value)
                  setAccounts(null)
                  setChosen(new Set())
                }}
                className={inputClass}
              >
                {taken.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </div>
            {text('org-role', 'Role in each account', roleName, setRoleName)}
            {text('org-region', 'Default region for servers', region, setRegion)}
          </div>
          {accounts && (
            <div className="max-h-56 overflow-y-auto rounded border border-gray-700">
              {accounts.map((account) => (
                <label
                  key={account.accountId}
                  className="flex items-center gap-2 px-3 py-1.5 text-xs text-gray-200 hover:bg-gray-700/50"
                >
                  <input
                    type="checkbox"
                    checked={chosen.has(account.accountId)}
                    onChange={() => {
                      const next = new Set(chosen)
                      if (!next.delete(account.accountId)) next.add(account.accountId)
                      setChosen(next)
                    }}
                  />
                  <span className="flex-1">{account.name}</span>
                  <span className="text-gray-400">{account.accountId}</span>
                </label>
              ))}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2">
            {text('name', 'Name', name, setName, 'Acme production')}
            {text('key-region', 'Default region', region, setRegion)}
            {text('key-id', 'Access key ID', accessKeyId, setAccessKeyId)}
            {text('secret', 'Secret access key', secretAccessKey, setSecretAccessKey, '', 'password')}
            {text('role', 'Role to assume (optional)', roleArn, setRoleArn, 'arn:aws:iam::…')}
            {text('mfa', 'MFA device (optional)', mfaSerial, setMfaSerial, 'arn:aws:iam::…:mfa/…')}
          </div>
        </>
      )}

      {error && <p className="text-xs text-red-300">{error}</p>}
      <div className="flex gap-2">
        {kind === 'sso' && !roles && (
          <button
            disabled={busy || !startUrl.trim()}
            onClick={() =>
              void run(async () =>
                setRoles(await call<SsoRole[]>('aws:sso-roles', { startUrl, ssoRegion }))
              )
            }
            className={primaryClass}
          >
            {busy ? 'Waiting for your browser…' : 'Sign in and list accounts'}
          </button>
        )}
        {kind === 'sso' && roles && (
          <button
            disabled={busy || chosen.size === 0}
            onClick={() => void saveRoles()}
            className={primaryClass}
          >
            Add {chosen.size || ''}
          </button>
        )}
        {kind === 'organization' && (
          <button
            disabled={busy || (accounts !== null && (chosen.size === 0 || !roleName.trim()))}
            onClick={() =>
              accounts
                ? void saveAccounts()
                : void run(async () => setAccounts(await call('aws:org-accounts', { name: source })))
            }
            className={primaryClass}
          >
            {accounts ? `Add ${chosen.size || ''}` : busy ? 'Asking AWS…' : 'List accounts'}
          </button>
        )}
        {kind === 'keys' && (
          <button
            disabled={busy || !name.trim() || !accessKeyId.trim() || !secretAccessKey.trim()}
            onClick={() => void saveKeys()}
            className={primaryClass}
          >
            Save
          </button>
        )}
        <button onClick={() => onDone()} className={buttonClass}>
          Cancel
        </button>
      </div>
    </div>
  )
}

function FindServers({
  profiles,
  busy,
  act,
  onOpenAccounts,
}: {
  profiles: AwsProfileSummary[]
  busy: boolean
  act: (label: string, work: () => Promise<string | void>) => Promise<void>
  onOpenAccounts: () => void
}) {
  const saved = useStore((state) => state.profiles)
  const sshKeys = useStore((state) => state.sshKeys)
  const loadProfiles = useStore((state) => state.loadProfiles)
  const loadConnectionGroups = useStore((state) => state.loadConnectionGroups)

  const [accounts, setAccounts] = useState<Set<string>>(new Set())
  const [regions, setRegions] = useState(() => localStorage.getItem(REGIONS_KEY) ?? '')
  const [found, setFound] = useState<{ instances: AwsInstance[]; problems: string[] } | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [search, setSearch] = useState('')
  const [username, setUsername] = useState('ec2-user')
  const [auth, setAuth] = useState('agent')
  const [keyPath, setKeyPath] = useState('')
  const [via, setVia] = useState<'ssm' | 'direct'>('ssm')
  const [groupByRegion, setGroupByRegion] = useState(true)

  const known = useMemo(
    () => new Set(saved.map((profile) => profile.details.instanceId).filter(Boolean)),
    [saved]
  )
  const shown = (found?.instances ?? []).filter((instance) =>
    [instance.name, instance.instanceId, instance.privateIp, ...Object.values(instance.tags)].some(
      (value) => value?.toLowerCase().includes(search.toLowerCase())
    )
  )

  const regionList = (): string[] => {
    const typed = regions.split(/[\s,]+/).filter(Boolean)
    if (typed.length > 0) return [...new Set(typed)]
    const own = profiles.filter((profile) => accounts.has(profile.name)).map((p) => p.region)
    return [...new Set(own.filter((region): region is string => Boolean(region)))]
  }

  const discover = () =>
    act('discover', async () => {
      const list = regionList()
      if (list.length === 0) throw new Error('Enter at least one region')
      localStorage.setItem(REGIONS_KEY, regions)
      setChosen(new Set())
      setFound(await call('aws:discover', { profiles: [...accounts], regions: list }))
    })

  const add = () =>
    act('import', async () => {
      const result = await call<{
        imported: number
        skipped: Array<{ name: string; reason: string }>
      }>('aws:import', {
        instances: found!.instances.filter((instance) => chosen.has(instance.instanceId)),
        options: {
          username,
          authMethod: auth === 'agent' || auth === 'password' ? auth : 'key',
          keyId: auth.startsWith('key:') ? auth.slice(4) : undefined,
          keyPath: auth === 'file' ? keyPath : undefined,
          via,
          groupByRegion,
        },
      })
      setChosen(new Set())
      await Promise.all([loadProfiles(), loadConnectionGroups()])
      const left = result.skipped.map((item) => `${item.name}: ${item.reason}`).join('; ')
      return `Added ${result.imported} servers.${left ? ` Skipped ${left}` : ''}`
    })

  if (profiles.length === 0) {
    return (
      <div className="flex-1 p-8 text-center text-sm text-gray-400">
        <p className="mb-3">Add an AWS account first.</p>
        <button onClick={onOpenAccounts} className={primaryClass}>
          Accounts
        </button>
      </div>
    )
  }

  return (
    <>
      <div className="px-4 py-3 border-b border-gray-700 space-y-2">
        <div className="flex flex-wrap gap-x-4 gap-y-1 max-h-24 overflow-y-auto">
          {profiles.map((profile) => (
            <label key={profile.name} className="flex items-center gap-1.5 text-xs text-gray-200">
              <input
                type="checkbox"
                checked={accounts.has(profile.name)}
                onChange={() => {
                  const next = new Set(accounts)
                  if (!next.delete(profile.name)) next.add(profile.name)
                  setAccounts(next)
                }}
              />
              {profile.name}
            </label>
          ))}
        </div>
        <div className="flex gap-2">
          <input
            aria-label="Regions"
            value={regions}
            onChange={(event) => setRegions(event.target.value)}
            placeholder="Regions, such as us-east-1, eu-west-1. Blank uses each account's own."
            className={inputClass}
          />
          <button
            disabled={busy || accounts.size === 0}
            onClick={() => void discover()}
            className={`${primaryClass} whitespace-nowrap`}
          >
            {busy ? 'Looking…' : 'Find servers'}
          </button>
        </div>
      </div>

      {found && found.problems.length > 0 && (
        <div className="px-4 py-2 border-b border-gray-700 max-h-24 overflow-y-auto">
          {found.problems.map((problem) => (
            <p key={problem} className="text-xs text-amber-300">
              {problem}
            </p>
          ))}
        </div>
      )}

      {found && found.instances.length > 0 && (
        <div className="flex items-center gap-3 px-4 py-2 border-b border-gray-700">
          <input
            aria-label="Filter servers"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Filter by name, address or tag"
            className={inputClass}
          />
          <button
            className={`${buttonClass} whitespace-nowrap`}
            onClick={() =>
              setChosen(
                new Set(shown.filter((i) => !known.has(i.instanceId)).map((i) => i.instanceId))
              )
            }
          >
            Select all shown
          </button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto">
        {found && found.instances.length === 0 && found.problems.length === 0 && (
          <p className="p-8 text-center text-sm text-gray-500">No servers in those regions.</p>
        )}
        {shown.map((instance) => (
          <label
            key={`${instance.awsProfile} ${instance.instanceId}`}
            className="flex items-center gap-3 px-4 py-2 border-b border-gray-700/50 hover:bg-gray-700/50"
          >
            <input
              type="checkbox"
              disabled={known.has(instance.instanceId)}
              checked={chosen.has(instance.instanceId)}
              onChange={() => {
                const next = new Set(chosen)
                if (!next.delete(instance.instanceId)) next.add(instance.instanceId)
                setChosen(next)
              }}
            />
            <div className="flex-1 min-w-0">
              <div className="text-sm text-gray-100 truncate">{instance.name}</div>
              <div className="text-xs text-gray-500 truncate">
                {[instance.instanceId, instance.privateIp, instance.region, instance.platform]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            </div>
            <span className="text-xs text-gray-400 whitespace-nowrap">
              {known.has(instance.instanceId)
                ? 'Already saved'
                : instance.state !== 'running'
                  ? instance.state
                  : instance.ssmOnline
                    ? 'Session Manager ready'
                    : 'No Session Manager'}
            </span>
          </label>
        ))}
      </div>

      {chosen.size > 0 && (
        <div className="px-4 py-3 border-t border-gray-700 space-y-2">
          <div className="flex flex-wrap items-end gap-2">
            <div className="w-36">
              <label htmlFor="aws-user" className={labelClass}>
                Username
              </label>
              <input
                id="aws-user"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                className={inputClass}
              />
            </div>
            <div className="flex-1 min-w-[10rem]">
              <label htmlFor="aws-auth" className={labelClass}>
                Sign in with
              </label>
              <select
                id="aws-auth"
                value={auth}
                onChange={(event) => setAuth(event.target.value)}
                className={inputClass}
              >
                <option value="agent">SSH agent</option>
                {sshKeys.map((key) => (
                  <option key={key.id} value={`key:${key.id}`}>
                    Key: {key.name}
                  </option>
                ))}
                <option value="file">Key file…</option>
                <option value="password">Password (set on each connection)</option>
              </select>
            </div>
            <div className="w-48">
              <label htmlFor="aws-via" className={labelClass}>
                Connect
              </label>
              <select
                id="aws-via"
                value={via}
                onChange={(event) => setVia(event.target.value as 'ssm' | 'direct')}
                className={inputClass}
              >
                <option value="ssm">Through Session Manager</option>
                <option value="direct">Directly</option>
              </select>
            </div>
          </div>
          {auth === 'file' && (
            <input
              aria-label="Private key file"
              value={keyPath}
              onChange={(event) => setKeyPath(event.target.value)}
              placeholder="C:\Users\me\.ssh\id_ed25519"
              className={inputClass}
            />
          )}
          <div className="flex items-center justify-between">
            <label className="flex items-center gap-2 text-xs text-gray-300">
              <input
                type="checkbox"
                checked={groupByRegion}
                onChange={(event) => setGroupByRegion(event.target.checked)}
              />
              Group by account and region
            </label>
            <button
              disabled={busy || !username.trim() || (auth === 'file' && !keyPath.trim())}
              onClick={() => void add()}
              className={primaryClass}
            >
              Add {chosen.size} server{chosen.size === 1 ? '' : 's'}
            </button>
          </div>
        </div>
      )}
    </>
  )
}
