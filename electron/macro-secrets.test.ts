import { EventEmitter } from 'events'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { MacroSchema, type Macro, type MacroStep } from '../src/shared/types'

vi.mock('./keychain', () => ({
  keytar: {
    getPassword: vi.fn().mockResolvedValue(null),
    setPassword: vi.fn(),
    deletePassword: vi.fn(),
  },
  getKeychainManager: vi.fn(),
}))
vi.mock('ssh2', () => ({ Client: class {}, ConnectConfig: {} }))

import { SSHManager } from './ssh-manager'

function makeFakeSession(id = 'session-1') {
  const written: string[] = []
  const session: any = Object.assign(new EventEmitter(), {
    id,
    profile: { id: 'p1', name: 'test', host: 'h', port: 22, username: 'u', authMethod: 'password' },
    client: { end: () => undefined },
    status: 'connected',
    lastActivity: new Date(),
    createdAt: new Date(),
    shell: { write: (text: string) => written.push(text) },
  })
  return { session, written }
}

const macro = (name: string, steps: Partial<MacroStep>[]): Macro =>
  MacroSchema.parse({ id: name, setId: 'set-1', name, steps })

describe('password manager references in buttons', () => {
  let manager: SSHManager
  const provider = vi.fn(async (names: string[]) => {
    const all: Record<string, string> = { SUDO_NKIRK: 'Tr0ub4dor&3' }
    return Object.fromEntries(names.filter((n) => n in all).map((n) => [n, all[n]]))
  })

  beforeEach(() => {
    manager = new SSHManager('/tmp/logs')
    manager.setSecretValueProvider(provider)
    provider.mockClear()
  })

  it('sends the value but records only the reference', async () => {
    const { session, written } = makeFakeSession()
    ;(manager as any).sessions.set(session.id, session)

    const result = await manager.runMacro(
      session.id,
      macro('sudo', [
        { type: 'send', text: 'sudo -i', appendEnter: true },
        { type: 'send', text: '{{secret:SUDO_NKIRK}}', appendEnter: true },
      ]),
      {}
    )

    expect(result.success).toBe(true)
    expect(written).toEqual(['sudo -i\n', 'Tr0ub4dor&3\n'])
    expect(result.commands).toEqual(['sudo -i', '{{secret:SUDO_NKIRK}}'])
    expect(JSON.stringify(result)).not.toContain('Tr0ub4dor')
  })

  it('refuses to send an unknown entry as literal text', async () => {
    const { session, written } = makeFakeSession()
    ;(manager as any).sessions.set(session.id, session)

    const result = await manager.runMacro(
      session.id,
      macro('typo', [{ type: 'send', text: '{{secret:TYPO}}', appendEnter: true }]),
      {}
    )

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/TYPO/)
    expect(written).toEqual([])
  })

  it('does not ask the store when a step has no reference', async () => {
    const { session } = makeFakeSession()
    ;(manager as any).sessions.set(session.id, session)
    await manager.runMacro(session.id, macro('plain', [{ type: 'send', text: 'ls' }]), {})
    expect(provider).not.toHaveBeenCalled()
  })
})
