import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import {
  AwsManagedProfileSchema,
  type AwsInstance,
  type AwsManagedProfile,
  type AwsProfileSummary,
} from '../../src/shared/aws'
import { signChannelUrl, type AwsApi, type AwsCredentials } from './aws-api'
import type { AwsSso, SecretStore } from './aws-sso'
import { SsmChannel } from './ssm-channel'

/**
 * AWS profiles, credentials, sessions and discovery.
 *
 * Profiles come from two places: the user's own `~/.aws`, which is read and
 * never written, and profiles made here, whose access keys are in the OS
 * keychain. Temporary credentials are held in memory only.
 */

type Section = Record<string, string>

/** The parts of the AWS INI dialect that profiles use. */
export function parseAwsIni(text: string): Map<string, Section> {
  const sections = new Map<string, Section>()
  let current: Section | null = null

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || /^\s*[#;]/.test(line)) continue
    const header = line.match(/^\s*\[\s*(.+?)\s*\]/)
    if (header) {
      const name = header[1].replace(/\s+/g, ' ')
      current = sections.get(name) ?? {}
      sections.set(name, current)
      continue
    }
    // Indented lines belong to a nested block such as `s3 =`, not the profile.
    if (/^\s/.test(line) || !current) continue
    const at = line.indexOf('=')
    if (at === -1) continue
    // A comment inside a value has to follow whitespace.
    current[line.slice(0, at).trim().toLowerCase()] = line
      .slice(at + 1)
      .replace(/\s[#;].*$/, '')
      .trim()
  }
  return sections
}

interface SsoSource {
  startUrl: string
  ssoRegion: string
  accountId: string
  roleName: string
  sessionName?: string
}

export interface AwsServiceOptions {
  api: AwsApi
  sso: Pick<AwsSso, 'token' | 'status' | 'signOut'>
  secrets: SecretStore
  storePath: string
  /** `~/.aws`. */
  awsDir: string
  /** Asks the person for a code. Null means they cancelled. */
  askMfa: (serial: string, profile: string) => Promise<string | null>
  now?: () => number
}

const EARLY_MS = 2 * 60_000
const keysAccount = (name: string) => `aws-keys:${name}`

/** AWS's error names, turned into what to do about them. */
export function explainAwsError(error: unknown, target?: string): Error {
  const { name = '', message = String(error) } = (error ?? {}) as Partial<Error>
  if (name === 'TargetNotConnected') {
    return new Error(
      `${target ?? 'The instance'} is not connected to Session Manager. Check it is running, its SSM agent is online, and its role allows Systems Manager.`
    )
  }
  if (/^(AccessDenied|UnauthorizedOperation)/.test(name)) {
    return new Error(`AWS refused this with your current role: ${message}`)
  }
  if (/^(ExpiredToken|UnrecognizedClient|InvalidClientTokenId)/.test(name)) {
    return new Error(`Your AWS credentials are expired or not valid: ${message}`)
  }
  return error instanceof Error ? error : new Error(message)
}

export class AwsService {
  private readonly cache = new Map<string, AwsCredentials>()
  private readonly pending = new Map<string, Promise<AwsCredentials>>()

  constructor(private readonly options: AwsServiceOptions) {}

  private now = () => this.options.now?.() ?? Date.now()

  // ------------------------------------------------------------- profiles

  managed(): AwsManagedProfile[] {
    if (!existsSync(this.options.storePath)) return []
    const parsed = JSON.parse(readFileSync(this.options.storePath, 'utf8'))
    return AwsManagedProfileSchema.array().parse(parsed)
  }

  private saveManaged(profiles: AwsManagedProfile[]) {
    const temp = `${this.options.storePath}.tmp`
    writeFileSync(temp, JSON.stringify(profiles, null, 2), { mode: 0o600 })
    renameSync(temp, this.options.storePath)
  }

  async saveProfile(
    input: AwsManagedProfile,
    keys?: { accessKeyId: string; secretAccessKey: string }
  ): Promise<void> {
    const profile = AwsManagedProfileSchema.parse(input)
    if (this.fileProfiles().has(profile.name)) {
      throw new Error(`"${profile.name}" is already a profile in ~/.aws. Choose another name.`)
    }
    if (profile.kind === 'keys') {
      if (keys) await this.options.secrets.set(keysAccount(profile.name), JSON.stringify(keys))
      else if (!(await this.options.secrets.get(keysAccount(profile.name)))) {
        throw new Error('Enter an access key and secret for this profile')
      }
    } else {
      await this.options.secrets.delete(keysAccount(profile.name))
    }
    this.saveManaged([...this.managed().filter((item) => item.name !== profile.name), profile])
    this.forget(profile.name)
  }

  async deleteProfile(name: string): Promise<void> {
    this.saveManaged(this.managed().filter((item) => item.name !== name))
    await this.options.secrets.delete(keysAccount(name))
    this.forget(name)
  }

  private readIni(file: string): Map<string, Section> {
    const path = join(this.options.awsDir, file)
    return existsSync(path) ? parseAwsIni(readFileSync(path, 'utf8')) : new Map()
  }

  /** Profiles in `~/.aws`, with the credentials file winning as it does in the CLI. */
  private fileProfiles(): Map<string, Section> {
    const profiles = new Map<string, Section>()
    for (const [header, section] of this.readIni('config')) {
      if (header === 'default') profiles.set('default', { ...section })
      else if (header.startsWith('profile ')) profiles.set(header.slice(8), { ...section })
    }
    for (const [name, section] of this.readIni('credentials')) {
      profiles.set(name, { ...profiles.get(name), ...section })
    }
    return profiles
  }

  private ssoOf(section: Section): SsoSource | null {
    if (!section.sso_account_id || !section.sso_role_name) return null
    const session = section.sso_session
      ? this.readIni('config').get(`sso-session ${section.sso_session}`)
      : section
    if (!session?.sso_start_url || !session.sso_region) return null
    return {
      startUrl: session.sso_start_url,
      ssoRegion: session.sso_region,
      accountId: section.sso_account_id,
      roleName: section.sso_role_name,
      sessionName: section.sso_session,
    }
  }

  async listProfiles(): Promise<AwsProfileSummary[]> {
    const live = (name: string) => {
      const credentials = this.cache.get(name)
      return credentials && this.fresh(credentials) ? credentials : null
    }
    const ssoSummary = async (sso: SsoSource) => ({
      kind: 'sso' as const,
      accountId: sso.accountId,
      roleName: sso.roleName,
      startUrl: sso.startUrl,
      ...(await this.options.sso.status(sso.startUrl, sso.ssoRegion, sso.sessionName)),
    })

    const summaries: AwsProfileSummary[] = []
    for (const profile of this.managed()) {
      const base = { name: profile.name, source: 'smartcom' as const, region: profile.region }
      if (profile.kind === 'sso') {
        summaries.push({ ...base, ...(await ssoSummary(profile)) })
      } else if (profile.kind === 'role') {
        const [, , , , accountId, role] = profile.roleArn.split(':')
        // Its state is that of the profile it starts from, filled in below.
        summaries.push({
          ...base,
          kind: 'role',
          accountId,
          roleName: role?.replace(/^role\//, ''),
          state: 'missing',
          expiresAt: live(profile.name)?.expiration?.toISOString(),
        })
      } else {
        const stored = await this.options.secrets.get(keysAccount(profile.name))
        summaries.push({
          ...base,
          kind: profile.roleArn ? 'role' : 'keys',
          state: stored ? 'valid' : 'missing',
          expiresAt: live(profile.name)?.expiration?.toISOString(),
        })
      }
    }

    for (const [name, section] of this.fileProfiles()) {
      const base = { name, source: 'file' as const, region: section.region }
      const sso = this.ssoOf(section)
      if (sso) {
        summaries.push({ ...base, ...(await ssoSummary(sso)) })
        continue
      }
      const kind = section.role_arn
        ? ('role' as const)
        : section.credential_process
          ? ('process' as const)
          : section.aws_access_key_id
            ? ('keys' as const)
            : ('other' as const)
      summaries.push({
        ...base,
        kind,
        state: kind === 'other' ? 'missing' : 'valid',
        expiresAt: live(name)?.expiration?.toISOString(),
      })
    }
    const states = new Map(summaries.map((summary) => [summary.name, summary.state]))
    for (const profile of this.managed()) {
      if (profile.kind !== 'role') continue
      const summary = summaries.find((item) => item.name === profile.name)!
      summary.state = states.get(profile.sourceProfile) ?? 'missing'
    }
    return summaries.sort((a, b) => a.name.localeCompare(b.name))
  }

  // ---------------------------------------------------------- credentials

  private fresh(credentials: AwsCredentials): boolean {
    return !credentials.expiration || credentials.expiration.getTime() - EARLY_MS > this.now()
  }

  forget(name: string) {
    this.cache.delete(name)
  }

  /**
   * Usable credentials for a profile, signing in on the way if that is needed
   * and allowed. Concurrent callers share one attempt, so opening ten servers
   * asks for one MFA code.
   */
  async credentials(name: string, options: { interactive: boolean }): Promise<AwsCredentials> {
    const cached = this.cache.get(name)
    if (cached && this.fresh(cached)) return cached

    // Kept apart by kind: a background check must not make a person's own
    // connection fail just because it asked first.
    const key = `${options.interactive} ${name}`
    const running = this.pending.get(key)
    if (running) return running

    const attempt = this.resolve(name, options.interactive, [])
      .then((credentials) => {
        this.cache.set(name, credentials)
        return credentials
      })
      .finally(() => this.pending.delete(key))
    this.pending.set(key, attempt)
    return attempt
  }

  private async mfaCode(serial: string, profile: string, interactive: boolean): Promise<string> {
    if (!interactive) {
      throw new Error(`The AWS profile "${profile}" needs an MFA code. Connect with it once yourself.`)
    }
    const code = await this.options.askMfa(serial, profile)
    if (!code) throw new Error('MFA was cancelled')
    return code.trim()
  }

  private async fromSso(sso: SsoSource, interactive: boolean): Promise<AwsCredentials> {
    const get = async (force: boolean) => {
      const token = await this.options.sso.token(sso.startUrl, sso.ssoRegion, {
        interactive,
        sessionName: sso.sessionName,
        force,
      })
      return this.options.api.roleCredentials(
        sso.ssoRegion,
        token.accessToken,
        sso.accountId,
        sso.roleName
      )
    }
    try {
      return await get(false)
    } catch (error) {
      // The portal can end a session early; the token still looks current here.
      if ((error as Error)?.name === 'UnauthorizedException' && interactive) return get(true)
      throw error
    }
  }

  private async resolve(
    name: string,
    interactive: boolean,
    chain: string[]
  ): Promise<AwsCredentials> {
    if (chain.includes(name)) {
      throw new Error(`AWS profiles refer to each other in a loop: ${[...chain, name].join(' → ')}`)
    }

    const managed = this.managed().find((profile) => profile.name === name)
    if (managed?.kind === 'sso') return this.fromSso(managed, interactive)
    if (managed?.kind === 'role') {
      const source = await this.resolve(managed.sourceProfile, interactive, [...chain, name])
      return this.options.api.assumeRole(managed.region, source, { roleArn: managed.roleArn })
    }
    if (managed) {
      const raw = await this.options.secrets.get(keysAccount(name))
      if (!raw) throw new Error(`No access key is stored for the AWS profile "${name}"`)
      const base = JSON.parse(raw) as AwsCredentials
      const { roleArn, mfaSerial, region } = managed
      if (!roleArn && !mfaSerial) return base
      const mfaCode = mfaSerial ? await this.mfaCode(mfaSerial, name, interactive) : undefined
      return roleArn
        ? this.options.api.assumeRole(region, base, { roleArn, mfaSerial, mfaCode })
        : this.options.api.sessionToken(region, base, mfaSerial!, mfaCode!)
    }

    const section = this.fileProfiles().get(name)
    if (!section) throw new Error(`There is no AWS profile called "${name}" on this computer`)

    const sso = this.ssoOf(section)
    if (sso) return this.fromSso(sso, interactive)

    // Resolved here rather than by the SDK so that a role on top of an SSO
    // profile signs in through the app like everything else.
    if (section.role_arn && section.source_profile) {
      const own = section.source_profile === name
      const base = own
        ? this.staticKeys(section, name)
        : await this.resolve(section.source_profile, interactive, [...chain, name])
      const mfaSerial = section.mfa_serial
      return this.options.api.assumeRole(section.region ?? 'us-east-1', base, {
        roleArn: section.role_arn,
        externalId: section.external_id,
        mfaSerial,
        mfaCode: mfaSerial ? await this.mfaCode(mfaSerial, name, interactive) : undefined,
      })
    }

    if (section.aws_access_key_id) return this.staticKeys(section, name)

    // credential_process and the rest behave exactly as they do for the CLI.
    const { fromIni } = await import('@aws-sdk/credential-providers')
    return fromIni({
      profile: name,
      ignoreCache: true,
      filepath: join(this.options.awsDir, 'credentials'),
      configFilepath: join(this.options.awsDir, 'config'),
      mfaCodeProvider: (serial) => this.mfaCode(serial, name, interactive),
    })()
  }

  private staticKeys(section: Section, name: string): AwsCredentials {
    if (!section.aws_access_key_id || !section.aws_secret_access_key) {
      throw new Error(`The AWS profile "${name}" has no access key`)
    }
    return {
      accessKeyId: section.aws_access_key_id,
      secretAccessKey: section.aws_secret_access_key,
      sessionToken: section.aws_session_token,
    }
  }

  async signIn(name: string): Promise<{ accountId: string; arn: string }> {
    this.forget(name)
    const credentials = await this.credentials(name, { interactive: true })
    return this.options.api.callerIdentity(this.regionOf(name), credentials)
  }

  async signOut(name: string): Promise<void> {
    const managed = this.managed().find((profile) => profile.name === name)
    const section = this.fileProfiles().get(name)
    const sso = managed?.kind === 'sso' ? managed : section ? this.ssoOf(section) : null
    if (sso) {
      await this.options.sso.signOut(sso.startUrl, sso.ssoRegion)
      // Other profiles on the same portal hold credentials from that sign-in.
      this.cache.clear()
    } else {
      this.forget(name)
    }
  }

  private regionOf(name: string): string {
    return (
      this.managed().find((profile) => profile.name === name)?.region ??
      this.fileProfiles().get(name)?.region ??
      'us-east-1'
    )
  }

  /** The accounts and roles a person can use, for adding several at once. */
  async listSsoRoles(startUrl: string, ssoRegion: string) {
    const token = await this.options.sso.token(startUrl, ssoRegion, { interactive: true })
    return this.options.api.listSsoRoles(ssoRegion, token.accessToken)
  }

  /** Accounts in the organization, as its management or a delegated account sees it. */
  async listOrganizationAccounts(name: string) {
    const credentials = await this.credentials(name, { interactive: true })
    try {
      return await this.options.api.listAccounts(this.regionOf(name), credentials)
    } catch (error) {
      if ((error as Error)?.name === 'AWSOrganizationsNotInUseException') {
        throw new Error(`The account behind "${name}" is not in an organization`)
      }
      throw explainAwsError(error)
    }
  }

  // ------------------------------------------------- sessions and discovery

  /** A stream to the SSH port of an instance, through Session Manager. */
  async openChannel(
    target: { awsProfile: string; region: string; instanceId: string; port: number },
    options: { interactive: boolean }
  ): Promise<SsmChannel> {
    const { awsProfile, region, instanceId, port } = target
    const { api } = this.options
    // Asked for each time: a session can outlast the credentials it began with.
    const current = () => this.credentials(awsProfile, { interactive: false })

    try {
      const credentials = await this.credentials(awsProfile, options)
      const session = await api.startSession(region, credentials, instanceId, port)
      const terminate = async () =>
        api.terminateSession(region, await current(), session.sessionId)
      return await new SsmChannel({
        ...session,
        targetId: instanceId,
        headers: async (url) => signChannelUrl(url, region, await current()),
        resume: async () => api.resumeSession(region, await current(), session.sessionId),
        terminate,
        generateDataKey: async (keyId, context) =>
          api.generateDataKey(region, await current(), keyId, context),
      }).open()
    } catch (error) {
      throw explainAwsError(error, instanceId)
    }
  }

  /**
   * Instances one profile can see in some regions. EC2 and Systems Manager are
   * asked separately because a role may be allowed only one; each refusal is
   * reported rather than shown as "no servers".
   */
  async discover(
    awsProfile: string,
    regions: string[],
    options: { interactive: boolean }
  ): Promise<{ instances: AwsInstance[]; problems: string[] }> {
    const credentials = await this.credentials(awsProfile, options)
    const problems: string[] = []
    const attempt = async <T>(what: string, region: string, work: Promise<T[]>): Promise<T[]> => {
      try {
        return await work
      } catch (error) {
        problems.push(`${what} in ${region}: ${explainAwsError(error).message}`)
        return []
      }
    }

    const perRegion = await Promise.all(
      regions.map(async (region) => {
        const [ec2, ssm] = await Promise.all([
          attempt('EC2', region, this.options.api.listEc2(region, credentials)),
          attempt('Systems Manager', region, this.options.api.listSsm(region, credentials)),
        ])
        const agents = new Map(ssm.map((record) => [record.instanceId, record]))
        const found: AwsInstance[] = ec2
          .filter((record) => record.state !== 'terminated')
          .map((record) => {
            const agent = agents.get(record.instanceId)
            agents.delete(record.instanceId)
            return {
              ...record,
              region,
              awsProfile,
              name: record.tags.Name || agent?.name || record.instanceId,
              platform: agent?.platform || record.platform,
              ssmOnline: agent?.online ?? false,
              agentVersion: agent?.agentVersion,
            }
          })
        // What is left is managed by Systems Manager without being an EC2
        // instance we can see: on-premises servers, mostly.
        for (const agent of agents.values()) {
          found.push({
            instanceId: agent.instanceId,
            name: agent.name || agent.instanceId,
            region,
            awsProfile,
            state: agent.online ? 'running' : 'unknown',
            platform: agent.platform,
            privateIp: agent.ip,
            tags: {},
            ssmOnline: agent.online,
            agentVersion: agent.agentVersion,
          })
        }
        return found
      })
    )

    return {
      instances: perRegion.flat().sort((a, b) => a.name.localeCompare(b.name)),
      problems,
    }
  }
}
