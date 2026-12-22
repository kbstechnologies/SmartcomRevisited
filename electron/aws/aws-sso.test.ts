import { createHash } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { AwsSso, type OidcApi, type SsoOptions } from './aws-sso'

const URL = 'https://example.awsapps.com/start'
const REGION = 'us-east-1'
const named = (name: string) => Object.assign(new Error(name), { name })

let clock: number
let vault: Map<string, string>
let api: { [K in keyof OidcApi]: Mock<any[], any> }
let openBrowser: Mock<any[], any>
let onPrompt: Mock<any[], any>

const make = (extra: Partial<SsoOptions> = {}) =>
  new AwsSso({
    secrets: {
      get: async (key) => vault.get(key) ?? null,
      set: async (key, value) => void vault.set(key, value),
      delete: async (key) => void vault.delete(key),
    },
    oidc: () => api as unknown as OidcApi,
    openBrowser: openBrowser as unknown as SsoOptions['openBrowser'],
    onPrompt: onPrompt as unknown as SsoOptions['onPrompt'],
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    ...extra,
  })

beforeEach(() => {
  clock = Date.parse('2026-12-22T12:00:00Z')
  vault = new Map()
  openBrowser = vi.fn(async () => undefined)
  onPrompt = vi.fn()
  api = {
    registerClient: vi.fn(async () => ({
      clientId: 'client',
      clientSecret: 'client-secret',
      expiresAt: new Date(clock + 90 * 86_400_000).toISOString(),
    })),
    startDevice: vi.fn(async () => ({
      deviceCode: 'device',
      userCode: 'ABCD-EFGH',
      verificationUrl: 'https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH',
      expiresIn: 600,
      interval: 5,
    })),
    createToken: vi.fn(async () => ({
      accessToken: 'token-1',
      expiresIn: 3600,
      refreshToken: 'refresh-1',
    })),
  }
})

describe('AwsSso', () => {
  it('opens the browser, waits for approval and reuses the result', async () => {
    api.createToken
      .mockRejectedValueOnce(named('AuthorizationPendingException'))
      .mockRejectedValueOnce(named('SlowDownException'))
    const sso = make()
    expect((await sso.status(URL, REGION)).state).toBe('missing')

    const token = await sso.token(URL, REGION, { interactive: true })
    expect(token.accessToken).toBe('token-1')
    expect(openBrowser).toHaveBeenCalledTimes(1)
    expect(onPrompt.mock.calls[0][0].userCode).toBe('ABCD-EFGH')
    expect(onPrompt).toHaveBeenLastCalledWith(null)

    await sso.token(URL, REGION, { interactive: false })
    expect(api.startDevice).toHaveBeenCalledTimes(1)
    expect((await sso.status(URL, REGION)).state).toBe('valid')
  })

  it('asks once however many servers are opened together', async () => {
    const sso = make()
    await Promise.all([1, 2, 3].map(() => sso.token(URL, REGION, { interactive: true })))
    expect(openBrowser).toHaveBeenCalledTimes(1)
  })

  it('refreshes quietly when it can, and signs in again when it cannot', async () => {
    const sso = make()
    await sso.token(URL, REGION, { interactive: true })
    clock += 2 * 3600_000
    expect((await sso.status(URL, REGION)).state).toBe('expired')

    api.createToken.mockResolvedValueOnce({ accessToken: 'token-2', expiresIn: 3600 })
    expect((await sso.token(URL, REGION, { interactive: false })).accessToken).toBe('token-2')
    expect(openBrowser).toHaveBeenCalledTimes(1)

    clock += 2 * 3600_000
    api.createToken.mockRejectedValueOnce(named('InvalidGrantException'))
    await expect(sso.token(URL, REGION, { interactive: false })).rejects.toThrow(/Sign in again/)
  })

  it('never opens a browser for unattended work', async () => {
    await expect(make().token(URL, REGION, { interactive: false })).rejects.toThrow(/Sign in/)
    expect(openBrowser).not.toHaveBeenCalled()
  })

  it('reports a declined and an abandoned sign-in', async () => {
    api.createToken.mockRejectedValueOnce(named('AccessDeniedException'))
    await expect(make().token(URL, REGION, { interactive: true })).rejects.toThrow(/declined/)
    api.createToken.mockRejectedValue(named('AuthorizationPendingException'))
    await expect(make().token(URL, REGION, { interactive: true })).rejects.toThrow(/in time/)
    expect(vault.size).toBe(0)
  })

  it('will not open anything but an https page', async () => {
    api.startDevice.mockResolvedValueOnce({
      deviceCode: 'd',
      userCode: 'u',
      verificationUrl: 'file:///c:/windows/system32/calc.exe',
      expiresIn: 600,
      interval: 5,
    })
    await expect(make().token(URL, REGION, { interactive: true })).rejects.toThrow(/https/)
    expect(openBrowser).not.toHaveBeenCalled()
  })

  it('signs out', async () => {
    const sso = make()
    await sso.token(URL, REGION, { interactive: true })
    await sso.signOut(URL, REGION)
    expect((await sso.status(URL, REGION)).state).toBe('missing')
  })

  describe('with the AWS CLI cache', () => {
    let cache: string
    beforeEach(() => {
      cache = mkdtempSync(join(tmpdir(), 'smartcom-sso-'))
    })
    afterEach(() => rmSync(cache, { recursive: true, force: true }))

    it('uses a sign-in the CLI already made, by session name', async () => {
      writeFileSync(
        join(cache, `${createHash('sha1').update('work').digest('hex')}.json`),
        JSON.stringify({
          accessToken: 'from-cli',
          expiresAt: new Date(clock + 3600_000).toISOString(),
        })
      )
      const token = await make({ cliCacheDir: cache }).token(URL, REGION, {
        interactive: false,
        sessionName: 'work',
      })
      expect(token.accessToken).toBe('from-cli')
    })
  })
})
