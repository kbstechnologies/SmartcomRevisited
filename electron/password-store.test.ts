import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PasswordStore, passwordAccount, type SecretBackend } from './password-store'

class MemoryBackend implements SecretBackend {
  data = new Map<string, string>()
  async getPassword(service: string, account: string) {
    return this.data.get(`${service}:${account}`) ?? null
  }
  async setPassword(service: string, account: string, password: string) {
    this.data.set(`${service}:${account}`, password)
  }
  async deletePassword(service: string, account: string) {
    return this.data.delete(`${service}:${account}`)
  }
}

describe('PasswordStore', () => {
  let dir: string
  let backend: MemoryBackend
  let path: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pwstore-'))
    path = join(dir, 'passwords.json')
    backend = new MemoryBackend()
  })

  it('keeps values in the backend and only metadata on disk', async () => {
    const store = new PasswordStore(path, backend, 'svc')
    await store.save({ name: 'SUDO_NKIRK', username: 'nkirk', password: 's3cret-value' })

    const onDisk = readFileSync(path, 'utf8')
    expect(onDisk).toContain('SUDO_NKIRK')
    expect(onDisk).not.toContain('s3cret-value')
    expect(await backend.getPassword('svc', passwordAccount('SUDO_NKIRK'))).toBe('s3cret-value')
    expect(store.list()[0]).toMatchObject({ name: 'SUDO_NKIRK', username: 'nkirk' })
    expect(JSON.stringify(store.list())).not.toContain('s3cret-value')
  })

  it('reloads the list from disk', async () => {
    await new PasswordStore(path, backend, 'svc').save({ name: 'A', password: 'xxxx' })
    expect(new PasswordStore(path, backend, 'svc').list().map((e) => e.name)).toEqual(['A'])
  })

  it('requires a password for a new entry but not for an update', async () => {
    const store = new PasswordStore(path, backend, 'svc')
    await expect(store.save({ name: 'A' })).rejects.toThrow(/needs a password/)
    await store.save({ name: 'A', password: 'first' })
    await store.save({ name: 'A', note: 'core routers' })
    expect(await store.values(['A'])).toEqual({ A: 'first' })
    expect(store.list()[0].note).toBe('core routers')
  })

  it('rejects names that cannot sit inside a reference', async () => {
    const store = new PasswordStore(path, backend, 'svc')
    await expect(store.save({ name: 'bad name', password: 'x' })).rejects.toThrow(/Names use/)
    await expect(store.save({ name: 'x}}', password: 'x' })).rejects.toThrow(/Names use/)
  })

  it('returns only the entries that exist', async () => {
    const store = new PasswordStore(path, backend, 'svc')
    await store.save({ name: 'A', password: 'aaaa' })
    expect(await store.values(['A', 'MISSING'])).toEqual({ A: 'aaaa' })
  })

  it('removes the value as well as the label', async () => {
    const store = new PasswordStore(path, backend, 'svc')
    await store.save({ name: 'A', password: 'aaaa' })
    expect(await store.remove('A')).toBe(true)
    expect(store.list()).toEqual([])
    expect(await backend.getPassword('svc', passwordAccount('A'))).toBeNull()
  })

  it('survives a corrupt list file', async () => {
    const { writeFileSync } = await import('fs')
    writeFileSync(path, '{not json')
    expect(new PasswordStore(path, backend, 'svc').list()).toEqual([])
  })
})
