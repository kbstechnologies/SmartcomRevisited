import { createHmac } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HostKeyStore,
  createHostVerifier,
  hostIdentity,
  keyFingerprint,
  keyType,
  parseKnownHosts,
} from './host-keys'

const blob = (type: string, body: string): Buffer => {
  const name = Buffer.from(type)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(name.length)
  return Buffer.concat([length, name, Buffer.from(body)])
}

const ED = blob('ssh-ed25519', 'first')
const ED_OTHER = blob('ssh-ed25519', 'second')
const RSA = blob('ssh-rsa', 'third')

let directory: string
let storePath: string
let knownHosts: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'smartcom-hostkeys-'))
  storePath = join(directory, 'host-keys.json')
  knownHosts = join(directory, 'known_hosts')
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

const verify = (
  store: HostKeyStore,
  key: Buffer,
  options: Parameters<typeof createHostVerifier>[2] = {}
) => new Promise<boolean>((resolve) => createHostVerifier(store, 'web', options)(key, resolve))

describe('identities and keys', () => {
  it('writes a non-default port the way known_hosts does', () => {
    expect(hostIdentity('Web.Example', 22)).toBe('web.example')
    expect(hostIdentity('web', 2222)).toBe('[web]:2222')
  })

  it('reads the type and never throws on a malformed blob', () => {
    expect(keyType(ED)).toBe('ssh-ed25519')
    expect(keyType(Buffer.from([0, 0]))).toBe('unknown')
    expect(keyType(Buffer.from([255, 255, 255, 255, 1]))).toBe('unknown')
    expect(keyFingerprint(ED)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)
  })
})

describe('known_hosts', () => {
  const key = ED.toString('base64')

  it('matches plain, wildcard, negated and hashed hosts', () => {
    const salt = Buffer.from('0123456789abcdef0123')
    const digest = createHmac('sha1', salt).update('hidden').digest('base64')
    const text = [
      '# comment',
      `web,10.0.0.1 ssh-ed25519 ${key}`,
      `*.lab,!bad.lab ssh-ed25519 ${key}`,
      `|1|${salt.toString('base64')}|${digest} ssh-ed25519 ${key}`,
      `@cert-authority ca ssh-ed25519 ${key}`,
    ].join('\n')

    for (const host of ['web', '10.0.0.1', 'a.lab', 'hidden']) {
      expect(parseKnownHosts(text, host), host).toHaveLength(1)
    }
    for (const host of ['bad.lab', 'other', 'ca', 'webx']) {
      expect(parseKnownHosts(text, host), host).toHaveLength(0)
    }
  })

  it('trusts a listed key, warns on another, and always refuses a revoked one', async () => {
    writeFileSync(
      knownHosts,
      `web ssh-ed25519 ${key}\n@revoked web ssh-rsa ${RSA.toString('base64')}\n`
    )
    const store = new HostKeyStore(storePath, knownHosts)
    expect(store.check('web', ED).status).toBe('trusted')
    expect(store.check('web', ED_OTHER).status).toBe('changed')

    const prompt = vi.fn(async () => true)
    expect(await verify(store, RSA, { prompt })).toBe(false)
    expect(prompt).not.toHaveBeenCalled()
  })
})

describe('verifying', () => {
  it('asks once for a new host, then remembers it across restarts', async () => {
    const prompt = vi.fn(async () => true)
    expect(await verify(new HostKeyStore(storePath), ED, { prompt })).toBe(true)
    expect(await verify(new HostKeyStore(storePath), ED, { prompt })).toBe(true)
    expect(prompt).toHaveBeenCalledTimes(1)
  })

  it('stores nothing when the operator says no', async () => {
    const store = new HostKeyStore(storePath)
    const onRefused = vi.fn()
    expect(await verify(store, ED, { prompt: async () => false, onRefused })).toBe(false)
    expect(store.list()).toEqual([])
    expect(onRefused.mock.calls[0][0]).toContain('not accepted')
  })

  it('refuses unknown and changed hosts when there is nobody to ask', async () => {
    const store = new HostKeyStore(storePath)
    const onRefused = vi.fn()
    expect(await verify(store, ED, { onRefused })).toBe(false)
    store.trust('web', ED)
    expect(await verify(store, ED)).toBe(true)
    expect(await verify(store, ED_OTHER, { onRefused })).toBe(false)
    expect(onRefused.mock.calls[1][0]).toContain('has changed')
  })

  it('tells a changed key from a new kind of key, and replaces on acceptance', async () => {
    const store = new HostKeyStore(storePath)
    store.trust('web', ED)
    expect(store.check('web', ED_OTHER).status).toBe('changed')
    expect(store.check('web', RSA).status).toBe('new-type')

    expect(await verify(store, ED_OTHER, { prompt: async () => true })).toBe(true)
    expect(store.check('web', ED).status).toBe('changed')
  })

  it('refuses, rather than treating every host as new, when the store is corrupt', async () => {
    writeFileSync(storePath, '{ not json')
    const prompt = vi.fn(async () => true)
    const onRefused = vi.fn()
    expect(await verify(new HostKeyStore(storePath), ED, { prompt, onRefused })).toBe(false)
    expect(prompt).not.toHaveBeenCalled()
    expect(onRefused.mock.calls[0][0]).toContain('could not be read')
  })

  it('reports when it is waiting on a person, so a connect timer can pause', async () => {
    const waiting: boolean[] = []
    await verify(new HostKeyStore(storePath), ED, {
      prompt: async () => true,
      onPrompt: (value) => waiting.push(value),
    })
    expect(waiting).toEqual([true, false])
  })
})
