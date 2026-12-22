import { createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import type { AwsAuthState, AwsSignInPrompt } from '../../src/shared/aws'

/**
 * IAM Identity Center (AWS SSO) sign-in, done by the app itself.
 *
 * The device flow: AWS issues a code, the system browser opens on AWS's own
 * page, and the person signs in there with whatever MFA or Duo their
 * organisation requires. SmartCOM never sees the password. What comes back is
 * a token, which goes to the OS keychain and nowhere else.
 */

export interface SsoToken {
  accessToken: string
  expiresAt: string
  refreshToken?: string
  clientId?: string
  clientSecret?: string
  clientExpiresAt?: string
}

export interface SecretStore {
  get(account: string): Promise<string | null>
  set(account: string, value: string): Promise<void>
  delete(account: string): Promise<void>
}

/** The four calls used, so tests can stand in for AWS. */
export interface OidcApi {
  registerClient(): Promise<{ clientId: string; clientSecret: string; expiresAt: string }>
  startDevice(input: { clientId: string; clientSecret: string; startUrl: string }): Promise<{
    deviceCode: string
    userCode: string
    verificationUrl: string
    expiresIn: number
    interval: number
  }>
  createToken(input: {
    clientId: string
    clientSecret: string
    deviceCode?: string
    refreshToken?: string
  }): Promise<{ accessToken: string; expiresIn: number; refreshToken?: string }>
}

export interface SsoOptions {
  secrets: SecretStore
  oidc: (region: string) => OidcApi
  openBrowser: (url: string) => Promise<void>
  onPrompt?: (prompt: AwsSignInPrompt | null) => void
  /** `~/.aws/sso/cache`, so a sign-in made with the AWS CLI counts here too. */
  cliCacheDir?: string
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** Treated as expired this early, so a token cannot run out mid-call. */
const EARLY_MS = 60_000

export class AwsSso {
  /** One sign-in per portal: ten servers opened at once is one browser tab. */
  private readonly running = new Map<string, Promise<SsoToken>>()

  constructor(private readonly options: SsoOptions) {}

  private now = () => this.options.now?.() ?? Date.now()

  private account(startUrl: string, region: string): string {
    const id = createHash('sha256').update(`${region} ${startUrl}`).digest('hex').slice(0, 32)
    return `aws-sso:${id}`
  }

  private usable(token: SsoToken | null): token is SsoToken {
    return Boolean(token) && Date.parse(token!.expiresAt) - EARLY_MS > this.now()
  }

  private async stored(startUrl: string, region: string): Promise<SsoToken | null> {
    const raw = await this.options.secrets.get(this.account(startUrl, region))
    if (!raw) return null
    try {
      return JSON.parse(raw) as SsoToken
    } catch {
      return null
    }
  }

  private fromCli(startUrl: string, sessionName?: string): SsoToken | null {
    if (!this.options.cliCacheDir) return null
    for (const key of [sessionName, startUrl]) {
      if (!key) continue
      const file = join(
        this.options.cliCacheDir,
        `${createHash('sha1').update(key).digest('hex')}.json`
      )
      if (!existsSync(file)) continue
      try {
        const { accessToken, expiresAt } = JSON.parse(readFileSync(file, 'utf8'))
        if (typeof accessToken === 'string' && typeof expiresAt === 'string') {
          return { accessToken, expiresAt }
        }
      } catch {
        /* a half-written cache file is the same as none */
      }
    }
    return null
  }

  async status(
    startUrl: string,
    region: string,
    sessionName?: string
  ): Promise<{ state: AwsAuthState; expiresAt?: string }> {
    const candidates = [await this.stored(startUrl, region), this.fromCli(startUrl, sessionName)]
    const live = candidates.find((token) => this.usable(token))
    if (live) return { state: 'valid', expiresAt: live.expiresAt }
    const old = candidates.find(Boolean)
    return old ? { state: 'expired', expiresAt: old.expiresAt } : { state: 'missing' }
  }

  /**
   * A usable token, signing in only when there is no other way.
   * With `interactive: false` it throws instead of opening a browser.
   */
  async token(
    startUrl: string,
    region: string,
    options: { interactive: boolean; sessionName?: string; force?: boolean }
  ): Promise<SsoToken> {
    if (!options.force) {
      const own = await this.stored(startUrl, region)
      if (this.usable(own)) return own
      const cli = this.fromCli(startUrl, options.sessionName)
      if (this.usable(cli)) return cli

      const refreshed = own && (await this.refresh(startUrl, region, own))
      if (refreshed) return refreshed
    }

    if (!options.interactive) {
      throw new Error(`Your AWS sign-in for ${startUrl} has expired. Sign in again to continue.`)
    }

    const key = this.account(startUrl, region)
    const current = this.running.get(key)
    if (current) return current
    const attempt = this.signIn(startUrl, region).finally(() => this.running.delete(key))
    this.running.set(key, attempt)
    return attempt
  }

  private async refresh(
    startUrl: string,
    region: string,
    old: SsoToken
  ): Promise<SsoToken | null> {
    if (!old.refreshToken || !old.clientId || !old.clientSecret) return null
    if (old.clientExpiresAt && Date.parse(old.clientExpiresAt) <= this.now()) return null
    try {
      const next = await this.options.oidc(region).createToken({
        clientId: old.clientId,
        clientSecret: old.clientSecret,
        refreshToken: old.refreshToken,
      })
      return await this.save(startUrl, region, {
        ...old,
        accessToken: next.accessToken,
        refreshToken: next.refreshToken ?? old.refreshToken,
        expiresAt: new Date(this.now() + next.expiresIn * 1000).toISOString(),
      })
    } catch {
      return null // The organisation ended the session: a fresh sign-in is due.
    }
  }

  private async save(startUrl: string, region: string, token: SsoToken): Promise<SsoToken> {
    await this.options.secrets.set(this.account(startUrl, region), JSON.stringify(token))
    return token
  }

  private async signIn(startUrl: string, region: string): Promise<SsoToken> {
    const api = this.options.oidc(region)
    const sleep =
      this.options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
    const client = await api.registerClient()
    const device = await api.startDevice({ ...client, startUrl })

    // Only ever hand the browser a web page.
    if (!/^https:\/\//i.test(device.verificationUrl)) {
      throw new Error('AWS returned a sign-in address that is not https')
    }

    const deadline = this.now() + device.expiresIn * 1000
    this.options.onPrompt?.({
      startUrl,
      userCode: device.userCode,
      verificationUrl: device.verificationUrl,
      expiresAt: new Date(deadline).toISOString(),
    })

    try {
      await this.options.openBrowser(device.verificationUrl)
      let interval = Math.max(1, device.interval)

      while (this.now() < deadline) {
        await sleep(interval * 1000)
        try {
          const token = await api.createToken({ ...client, deviceCode: device.deviceCode })
          return await this.save(startUrl, region, {
            accessToken: token.accessToken,
            refreshToken: token.refreshToken,
            expiresAt: new Date(this.now() + token.expiresIn * 1000).toISOString(),
            clientId: client.clientId,
            clientSecret: client.clientSecret,
            clientExpiresAt: client.expiresAt,
          })
        } catch (error) {
          const name = (error as Error)?.name
          if (name === 'AuthorizationPendingException') continue
          if (name === 'SlowDownException') {
            interval += 5
            continue
          }
          if (name === 'AccessDeniedException') throw new Error('The AWS sign-in was declined')
          if (name === 'ExpiredTokenException') break
          throw error
        }
      }
      throw new Error('The AWS sign-in was not completed in time')
    } finally {
      this.options.onPrompt?.(null)
    }
  }

  async signOut(startUrl: string, region: string): Promise<void> {
    await this.options.secrets.delete(this.account(startUrl, region))
  }
}

/** The real thing. Loaded on use, so an install without AWS never pays for it. */
export function createOidcApi(region: string): OidcApi {
  const client = import('@aws-sdk/client-sso-oidc').then((sdk) => ({
    sdk,
    api: new sdk.SSOOIDCClient({ region }),
  }))

  return {
    async registerClient() {
      const { sdk, api } = await client
      const out = await api.send(
        new sdk.RegisterClientCommand({
          clientName: 'Smartcom Revisited',
          clientType: 'public',
          scopes: ['sso:account:access'],
        })
      )
      return {
        clientId: out.clientId!,
        clientSecret: out.clientSecret!,
        expiresAt: new Date((out.clientSecretExpiresAt ?? 0) * 1000).toISOString(),
      }
    },
    async startDevice({ clientId, clientSecret, startUrl }) {
      const { sdk, api } = await client
      const out = await api.send(
        new sdk.StartDeviceAuthorizationCommand({ clientId, clientSecret, startUrl })
      )
      return {
        deviceCode: out.deviceCode!,
        userCode: out.userCode!,
        verificationUrl: out.verificationUriComplete ?? out.verificationUri!,
        expiresIn: out.expiresIn ?? 600,
        interval: out.interval ?? 5,
      }
    },
    async createToken({ clientId, clientSecret, deviceCode, refreshToken }) {
      const { sdk, api } = await client
      const out = await api.send(
        new sdk.CreateTokenCommand({
          clientId,
          clientSecret,
          grantType: refreshToken
            ? 'refresh_token'
            : 'urn:ietf:params:oauth:grant-type:device_code',
          deviceCode,
          refreshToken,
        })
      )
      return {
        accessToken: out.accessToken!,
        expiresIn: out.expiresIn ?? 3600,
        refreshToken: out.refreshToken,
      }
    },
  }
}
