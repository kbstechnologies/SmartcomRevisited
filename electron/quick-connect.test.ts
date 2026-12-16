import { describe, expect, it, vi, beforeEach } from 'vitest'

const getPassword = vi.fn()
const setPassword = vi.fn()

vi.mock('./keychain', () => ({
  keytar: {
    getPassword: (...args: unknown[]) => getPassword(...args),
    setPassword: (...args: unknown[]) => setPassword(...args),
    deletePassword: vi.fn(),
  },
  getKeychainManager: vi.fn(),
}))
vi.mock('ssh2', () => ({
  Client: class {
    on() {
      return this
    }
    connect() {
      return this
    }
    end() {}
  },
  ConnectConfig: {},
}))

import { SSHManager } from './ssh-manager'
import type { Profile } from '../src/shared/types'

/**
 * Quick Connect sessions run under a `quick:<uuid>` id that names no saved
 * connection. The secret comes with the request; the keychain must never be
 * read for one (a stale entry under that name would be sent) nor written.
 */
const quickProfile = (over: Partial<Profile> = {}): Profile =>
  ({
    id: 'quick:1234',
    name: 'admin@10.0.0.1',
    transport: 'ssh',
    host: '10.0.0.1',
    port: 22,
    username: 'admin',
    authMethod: 'password',
    baudRate: 115200,
    dataBits: 8,
    stopBits: 1,
    parity: 'none',
    flowControl: 'none',
    shellArgs: [],
    shellKind: 'other',
    macroSetIds: [],
    tags: [],
    ...over,
  }) as Profile

describe('Quick Connect connect config', () => {
  let manager: SSHManager
  const build = (profile: Profile, secret?: string) =>
    (
      manager as unknown as {
        buildConnectConfig: (p: Profile, s?: string) => Promise<Record<string, unknown>>
      }
    ).buildConnectConfig(profile, secret)

  beforeEach(() => {
    getPassword.mockReset().mockResolvedValue('from-the-keychain')
    setPassword.mockReset()
    manager = new SSHManager('/tmp/logs')
    manager.setGlobalVariableProvider(() => ({ VAULT_PW: 'hunter2' }))
  })

  it('uses the typed password and never reads the keychain', async () => {
    const config = await build(quickProfile(), 'typed-pw')
    expect(config.password).toBe('typed-pw')
    expect(getPassword).not.toHaveBeenCalled()
    expect(setPassword).not.toHaveBeenCalled()
  })

  it('sends no password at all when none was typed', async () => {
    const config = await build(quickProfile())
    expect(config.password).toBeUndefined()
    expect(getPassword).not.toHaveBeenCalled()
  })

  it('resolves {{NAME}} in a typed password like a saved one', async () => {
    const config = await build(quickProfile(), '{{VAULT_PW}}')
    expect(config.password).toBe('hunter2')
  })

  it('still reads the keychain for a saved connection', async () => {
    const config = await build(quickProfile({ id: 'p1' }))
    expect(config.password).toBe('from-the-keychain')
    expect(getPassword).toHaveBeenCalledWith(expect.any(String), 'p1:password')
  })
})
