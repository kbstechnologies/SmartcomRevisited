import { EventEmitter } from 'events'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { MacroSchema, type Macro } from '../src/shared/types'

// The engine pulls in Electron and ssh2 through these modules; neither is
// needed to exercise the macro flow itself.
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

/**
 * "Set title" button step: renames the open session's tab, never the saved
 * connection, and types nothing into the shell.
 */

function makeFakeSession(id = 'session-1') {
  const written: string[] = []
  const session: any = Object.assign(new EventEmitter(), {
    id,
    profile: { id: 'p1', name: 'core-sw1', host: 'h', port: 22, username: 'u', authMethod: 'password' },
    client: { end: () => undefined },
    status: 'connected',
    lastActivity: new Date(),
    createdAt: new Date(),
    shell: { write: (text: string) => written.push(text) },
  })
  return { session, written }
}

type StepLiteral = Record<string, unknown>

const macro = (name: string, steps: StepLiteral[]): Macro =>
  MacroSchema.parse({ id: name, setId: 'set-1', name, steps })

describe('setTitle step', () => {
  let manager: SSHManager
  let events: Array<{ sessionId: string; title: string | null }>

  beforeEach(() => {
    manager = new SSHManager('/tmp/logs')
    events = []
    manager.on('session-title-changed', (sessionId: string, title: string | null) =>
      events.push({ sessionId, title })
    )
  })

  it('sets the tab title, with variables, and types nothing', async () => {
    const { session, written } = makeFakeSession()
    ;(manager as any).sessions.set(session.id, session)

    const result = await manager.runMacro(
      session.id,
      macro('rename', [{ type: 'setTitle', title: '{{SITE}} — UPGRADING' }]),
      { SITE: 'ORL' }
    )

    expect(result.success).toBe(true)
    expect(written).toEqual([])
    expect(events).toEqual([{ sessionId: 'session-1', title: 'ORL — UPGRADING' }])
    expect(session.title).toBe('ORL — UPGRADING')
    // Session only: the saved connection keeps its name.
    expect(session.profile.name).toBe('core-sw1')
    expect(manager.listSessions()[0]).toMatchObject({ profileName: 'core-sw1', title: 'ORL — UPGRADING' })
  })

  it('an empty title goes back to the connection name', async () => {
    const { session } = makeFakeSession()
    session.title = 'UPGRADING'
    ;(manager as any).sessions.set(session.id, session)

    const result = await manager.runMacro(session.id, macro('reset', [{ type: 'setTitle', title: '' }]), {})

    expect(result.success).toBe(true)
    expect(session.title).toBeUndefined()
    expect(events).toEqual([{ sessionId: 'session-1', title: null }])
  })

  it('works inside a branch, unlike the session-control steps', async () => {
    const { session } = makeFakeSession()
    ;(manager as any).sessions.set(session.id, session)

    const run = manager.runMacro(
      session.id,
      macro('branch', [
        {
          type: 'if',
          pattern: 'ready',
          timeoutMs: 1000,
          thenSteps: [{ type: 'setTitle', title: 'READY' }],
          elseSteps: [{ type: 'setTitle', title: 'NOT READY' }],
        },
      ]),
      {}
    )
    await new Promise((resolve) => setImmediate(resolve))
    session.emit('output', 'ready\n')

    const result = await run
    expect(result.success).toBe(true)
    expect(session.title).toBe('READY')
  })
})
