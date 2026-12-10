import { EventEmitter } from 'events'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { MacroSchema, type Macro, type MacroStep } from '../src/shared/types'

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

import { SSHManager, stripAnsi } from './ssh-manager'

/** Minimal stand-in for a connected session: records everything written. */
function makeFakeSession(id = 'session-1') {
  const written: string[] = []
  const session: any = Object.assign(new EventEmitter(), {
    id,
    profile: { id: 'p1', name: 'test', host: 'h', port: 22, username: 'u', authMethod: 'password' },
    // `end` is stubbed rather than omitted so closeSession can be exercised.
    client: { end: () => undefined },
    status: 'connected',
    lastActivity: new Date(),
    createdAt: new Date(),
    shell: {
      write: (text: string) => written.push(text),
    },
  })
  return { session, written }
}

const macro = (name: string, steps: Partial<MacroStep>[], extra: Partial<Macro> = {}): Macro =>
  MacroSchema.parse({ id: name, setId: 'set-1', name, steps, ...extra })

/** Installs a fake session into the manager's private registry. */
function withSession(manager: SSHManager, session: any) {
  ;(manager as any).sessions.set(session.id, session)
}

describe('stripAnsi', () => {
  it('removes CSI, OSC, charset escapes and normalises newlines', () => {
    const E = ''
    expect(stripAnsi(`${E}[0;32muser@host${E}[0m:~$ ls\r\n`)).toBe('user@host:~$ ls\n')
    expect(stripAnsi(`${E}]0;titleprompt$ `)).toBe('prompt$ ')
    expect(stripAnsi(`${E}[1mBOLD${E}[m${E}(B done`)).toBe('BOLD done')
  })

  it('leaves ordinary text and tabs alone', () => {
    expect(stripAnsi('plain\ttext\r\n')).toBe('plain\ttext\n')
  })
})

describe('macro engine', () => {
  let manager: SSHManager

  beforeEach(() => {
    manager = new SSHManager('/tmp/logs')
  })

  it('sends interpolated text and honours appendEnter', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    const result = await manager.runMacro(
      session.id,
      macro('ping', [{ type: 'send', text: 'ping -c {{COUNT}} {{HOST}}', appendEnter: true }]),
      { HOST: '10.0.0.1', COUNT: '4' }
    )

    expect(result.success).toBe(true)
    expect(written).toEqual(['ping -c 4 10.0.0.1\r'])
  })

  it('falls back to field defaults when a variable is not supplied', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    await manager.runMacro(
      session.id,
      macro(
        'defaults',
        [{ type: 'send', text: 'echo {{GREETING}}', appendEnter: true }],
        {
          fields: [
            { name: 'GREETING', type: 'text', defaultValue: 'hello', options: [], required: false },
          ],
        }
      ),
      {}
    )

    expect(written).toEqual(['echo hello\r'])
  })

  it('leaves unknown placeholders untouched rather than blanking them', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    await manager.runMacro(session.id, macro('unknown', [{ type: 'send', text: 'echo {{NOPE}}' }]), {})
    expect(written).toEqual(['echo {{NOPE}}'])
  })

  it('runs another macro via callMacro and passes args down', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    const child = macro('child', [{ type: 'send', text: 'child sees {{VALUE}}', appendEnter: true }])
    const parent = macro('parent', [
      { type: 'callMacro', targetMacroId: 'child', args: { VALUE: '{{OUTER}}' } },
    ])

    manager.setMacroResolver({
      getMacro: (id) => (id === 'child' ? child : null),
      listMacrosInSet: () => [],
    })

    const result = await manager.runMacro(session.id, parent, { OUTER: 'from-parent' })

    expect(result.success).toBe(true)
    expect(written).toEqual(['child sees from-parent\r'])
  })

  it('runs every macro in a set via callSet, in order', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    const members = [
      macro('a', [{ type: 'send', text: 'first {{H}}', appendEnter: true }]),
      macro('b', [{ type: 'send', text: 'second {{H}}', appendEnter: true }]),
    ]

    manager.setMacroResolver({
      getMacro: () => null,
      listMacrosInSet: (setId) => (setId === 'set-x' ? members : []),
    })

    const result = await manager.runMacro(
      session.id,
      macro('runner', [{ type: 'callSet', targetSetId: 'set-x', args: { H: 'host1' } }]),
      {}
    )

    expect(result.success).toBe(true)
    expect(written).toEqual(['first host1\r', 'second host1\r'])
  })

  it('makes global variables available without the button declaring them', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)
    manager.setGlobalVariableProvider(() => ({ KBSTECHLOG: 'https://fake.com/log' }))

    const result = await manager.runMacro(
      session.id,
      macro('log', [{ type: 'send', text: 'wget {{KBSTECHLOG}}', appendEnter: true }]),
      {}
    )

    expect(result.success).toBe(true)
    expect(written).toEqual(['wget https://fake.com/log\r'])
  })

  it('lets a typed value and a field default beat a global of the same name', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)
    manager.setGlobalVariableProvider(() => ({ HOST: 'global-host', SITE: 'global-site' }))

    await manager.runMacro(
      session.id,
      macro('override', [{ type: 'send', text: 'ssh {{HOST}} {{SITE}}', appendEnter: true }], {
        fields: [
          { name: 'SITE', type: 'text', defaultValue: 'field-site', options: [], required: false },
        ],
      }),
      { HOST: 'typed-host' }
    )

    expect(written).toEqual(['ssh typed-host field-site\r'])
  })

  it('passes globals down into a called macro', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)
    manager.setGlobalVariableProvider(() => ({ KBSTECHLOG: 'https://fake.com/log' }))

    const child = macro('child', [{ type: 'send', text: 'curl {{KBSTECHLOG}}', appendEnter: true }])
    manager.setMacroResolver({
      getMacro: (id) => (id === 'child' ? child : null),
      listMacrosInSet: () => [],
    })

    await manager.runMacro(
      session.id,
      macro('parent', [{ type: 'callMacro', targetMacroId: 'child' }]),
      {}
    )

    expect(written).toEqual(['curl https://fake.com/log\r'])
  })

  it('runs the button anyway when the globals file cannot be read', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)
    manager.setGlobalVariableProvider(() => {
      throw new Error('globals file is unreadable')
    })

    const result = await manager.runMacro(
      session.id,
      macro('plain', [{ type: 'send', text: 'uptime', appendEnter: true }]),
      {}
    )

    expect(result.success).toBe(true)
    expect(written).toEqual(['uptime\r'])
  })

  it('detects recursion instead of looping forever', async () => {
    const { session } = makeFakeSession()
    withSession(manager, session)

    const selfCaller = macro('loop', [{ type: 'callMacro', targetMacroId: 'loop' }])
    manager.setMacroResolver({
      getMacro: () => selfCaller,
      listMacrosInSet: () => [],
    })

    const result = await manager.runMacro(session.id, selfCaller, {})

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/Recursive macro call detected/)
  })

  it('takes the then branch when the pattern appears', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    const run = manager.runMacro(
      session.id,
      macro('branch', [
        {
          type: 'if',
          pattern: 'ready',
          timeoutMs: 500,
          thenSteps: [{ type: 'send', text: 'MATCHED', appendEnter: true }] as any,
          elseSteps: [{ type: 'send', text: 'MISSED', appendEnter: true }] as any,
        },
      ]),
      {}
    )

    // Emitted after the listener is attached.
    setTimeout(() => session.emit('output', 'system is ready\n'), 20)

    const result = await run
    expect(result.success).toBe(true)
    expect(written).toEqual(['MATCHED\r'])
  })

  it('treats an expect timeout inside `if` as the else branch', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    const result = await manager.runMacro(
      session.id,
      macro('branch', [
        {
          type: 'if',
          pattern: 'never-appears',
          timeoutMs: 30,
          thenSteps: [{ type: 'send', text: 'MATCHED' }] as any,
          elseSteps: [{ type: 'send', text: 'MISSED' }] as any,
        },
      ]),
      {}
    )

    expect(result.success).toBe(true)
    expect(written).toEqual(['MISSED'])
  })

  it('fails the run when a bare expect times out', async () => {
    const { session } = makeFakeSession()
    withSession(manager, session)

    const result = await manager.runMacro(
      session.id,
      macro('waiter', [{ type: 'expect', pattern: 'nope', timeoutMs: 30 }]),
      {}
    )

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/Timeout waiting for pattern/)
  })

  /**
   * "Do you want to reboot?" — yes carries on to the command, no stops before
   * it. The whole point is that the guarded step must not run on a no.
   */
  describe('confirm step', () => {
    /** Answers the next confirm request the engine raises. */
    const answerWith = (manager: SSHManager, confirmed: boolean) =>
      new Promise<any>((resolve) => {
        manager.once('macro-confirm-request', (_sessionId: string, payload: any) => {
          resolve(payload)
          manager.submitMacroConfirm(payload.requestId, confirmed)
        })
      })

    it('runs the guarded steps when the operator says yes', async () => {
      const { session, written } = makeFakeSession()
      withSession(manager, session)

      const asked = answerWith(manager, true)
      const result = await manager.runMacro(
        session.id,
        macro('reboot', [
          { type: 'confirm', message: 'Do you want to reboot?' },
          { type: 'send', text: 'reboot', appendEnter: true },
        ]),
        {}
      )

      await asked
      expect(result.success).toBe(true)
      expect(written).toEqual(['reboot\r'])
    })

    it('stops before the guarded step when the operator says no', async () => {
      const { session, written } = makeFakeSession()
      withSession(manager, session)

      const asked = answerWith(manager, false)
      const result = await manager.runMacro(
        session.id,
        macro('reboot', [
          { type: 'confirm', message: 'Do you want to reboot?' },
          { type: 'send', text: 'reboot', appendEnter: true },
        ]),
        {}
      )

      await asked
      // Declining is a decision, not a failure.
      expect(result.success).toBe(true)
      expect(written).toEqual([])
    })

    it('interpolates variables into the question and the labels', async () => {
      const { session } = makeFakeSession()
      withSession(manager, session)

      const asked = answerWith(manager, false)
      await manager.runMacro(
        session.id,
        macro('reboot', [
          {
            type: 'confirm',
            title: 'Confirm {{ACTION}}',
            message: 'Do you want to {{ACTION}} {{HOST}}?',
            confirmLabel: '{{ACTION}}',
          },
        ]),
        { ACTION: 'reboot', HOST: 'core-sw-1' }
      )

      const payload = await asked
      expect(payload.message).toBe('Do you want to reboot core-sw-1?')
      expect(payload.title).toBe('Confirm reboot')
      expect(payload.confirmLabel).toBe('reboot')
      expect(payload.cancelLabel).toBe('No')
    })

    it('a no returns to the caller, unless exitAll stops the whole run', async () => {
      const { session, written } = makeFakeSession()
      withSession(manager, session)

      const child = macro('child', [
        { type: 'confirm', message: 'go on?' },
        { type: 'send', text: 'guarded' },
      ])
      manager.setMacroResolver({
        getMacro: (id) => (id === 'child' ? child : null),
        listMacrosInSet: () => [],
      })

      const asked = answerWith(manager, false)
      await manager.runMacro(
        session.id,
        macro('parent', [
          { type: 'callMacro', targetMacroId: 'child' },
          { type: 'send', text: 'after-child' },
        ]),
        {}
      )

      await asked
      // The guarded step is skipped, but the caller carries on.
      expect(written).toEqual(['after-child'])
    })
  })

  it('stops at an exit step but still reports success', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    const result = await manager.runMacro(
      session.id,
      macro('early', [
        { type: 'send', text: 'before' },
        { type: 'exit' },
        { type: 'send', text: 'after' },
      ]),
      {}
    )

    expect(result.success).toBe(true)
    expect(written).toEqual(['before'])
  })

  it('exit without exitAll returns to the caller, exit all unwinds everything', async () => {
    const child = macro('child', [{ type: 'send', text: 'c1' }, { type: 'exit' }])
    const childAll = macro('childAll', [{ type: 'send', text: 'c1' }, { type: 'exit', exitAll: true }])

    for (const [target, expected] of [
      [child, ['c1', 'parent-after']],
      [childAll, ['c1']],
    ] as const) {
      const manager2 = new SSHManager('/tmp/logs')
      const { session, written } = makeFakeSession()
      withSession(manager2, session)
      manager2.setMacroResolver({
        getMacro: () => target,
        listMacrosInSet: () => [],
      })

      const result = await manager2.runMacro(
        session.id,
        macro('parent', [
          { type: 'callMacro', targetMacroId: target.id },
          { type: 'send', text: 'parent-after' },
        ]),
        {}
      )

      expect(result.success).toBe(true)
      expect(written).toEqual([...expected])
    }
  })

  it('continueOnError lets the flow proceed past a failing step', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    const result = await manager.runMacro(
      session.id,
      macro('resilient', [
        { type: 'expect', pattern: 'nope', timeoutMs: 20, continueOnError: true },
        { type: 'send', text: 'still ran' },
      ]),
      {}
    )

    expect(result.success).toBe(true)
    expect(written).toEqual(['still ran'])
  })

  it('collects inline form answers and uses them in later steps', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    manager.on('macro-form-request', (_sessionId: string, payload: any) => {
      // Stand in for the operator filling the popup.
      setTimeout(() => manager.submitMacroForm(payload.requestId, { TARGET: '10.9.9.9' }), 5)
    })

    const result = await manager.runMacro(
      session.id,
      macro('inline', [
        { type: 'form', title: 'Where to?', fields: [{ name: 'TARGET', type: 'text', defaultValue: '', options: [], required: true }] } as any,
        { type: 'send', text: 'ssh {{TARGET}}', appendEnter: true },
      ]),
      {}
    )

    expect(result.success).toBe(true)
    expect(written).toEqual(['ssh 10.9.9.9\r'])
  })

  it('dismissing an inline form stops the run without sending anything further', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    manager.on('macro-form-request', (_sessionId: string, payload: any) => {
      setTimeout(() => manager.submitMacroForm(payload.requestId, null), 5)
    })

    const result = await manager.runMacro(
      session.id,
      macro('inline', [
        { type: 'form', fields: [{ name: 'X', type: 'text', defaultValue: '', options: [], required: true }] } as any,
        { type: 'send', text: 'should not run' },
      ]),
      {}
    )

    expect(result.success).toBe(true)
    expect(written).toEqual([])
  })

  it('pause blocks until resumed', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    const run = manager.runMacro(
      session.id,
      macro('paused', [{ type: 'pause', message: 'hold' }, { type: 'send', text: 'go' }]),
      {}
    )

    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(written).toEqual([]) // still parked

    expect(manager.resumeMacro(session.id)).toBe(true)
    const result = await run

    expect(result.success).toBe(true)
    expect(written).toEqual(['go'])
  })

  it('repeats a send the requested number of times', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    await manager.runMacro(
      session.id,
      macro('repeat', [{ type: 'send', text: 'x', repeat: 3 }]),
      {}
    )

    expect(written).toEqual(['x', 'x', 'x'])
  })

  it('refuses to run against a session that is not connected', async () => {
    const result = await manager.runMacro('missing', macro('n', [{ type: 'send', text: 'x' }]), {})
    expect(result.success).toBe(false)
    expect(result.error).toBe('Session not connected')
  })
})

/**
 * The run lock.
 *
 * Two macros on one shell were previously impossible only because the button
 * panel disabled every button while any macro ran anywhere. That flag was
 * global, so it also blocked work on other hosts — removing it is what makes a
 * long-running button usable, and what turns this from theory into the thing
 * keeping the shell coherent.
 */
describe('one macro per session', () => {
  let manager: SSHManager

  beforeEach(() => {
    manager = new SSHManager('/tmp/logs')
  })

  it('refuses a second macro on the same session, naming what is running', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    // A pause parks the first run indefinitely, which is what a long capture
    // looks like from the engine's point of view.
    const first = manager.runMacro(session.id, macro('capture', [{ type: 'pause' }]), {})
    await new Promise((resolve) => setImmediate(resolve))

    const second = await manager.runMacro(
      session.id,
      macro('other', [{ type: 'send', text: 'show version', appendEnter: true }]),
      {}
    )

    expect(second.success).toBe(false)
    expect(second.error).toMatch(/capture/)
    expect(second.error).toMatch(/already running/i)
    // The refused run must not have written into the shell the first one owns.
    expect(written).toEqual([])

    manager.resumeMacro(session.id)
    await first
  })

  it('allows the same macro on a different session at the same time', async () => {
    const a = makeFakeSession('session-a')
    const b = makeFakeSession('session-b')
    withSession(manager, a.session)
    withSession(manager, b.session)

    const running = manager.runMacro(a.session.id, macro('long', [{ type: 'pause' }]), {})
    await new Promise((resolve) => setImmediate(resolve))

    // This is the whole point: host A being busy must not block host B.
    const other = await manager.runMacro(
      b.session.id,
      macro('quick', [{ type: 'send', text: 'uptime', appendEnter: true }]),
      {}
    )

    expect(other.success).toBe(true)
    expect(b.written).toEqual(['uptime\r'])

    manager.resumeMacro(a.session.id)
    await running
  })

  it('reports what is in flight, for the close and quit warnings', async () => {
    const { session } = makeFakeSession()
    withSession(manager, session)

    expect(manager.listRunningMacros()).toEqual([])
    expect(manager.isSessionBusy(session.id)).toBe(false)

    const run = manager.runMacro(session.id, macro('capture', [{ type: 'pause' }]), {})
    await new Promise((resolve) => setImmediate(resolve))

    const running = manager.listRunningMacros()
    expect(running).toHaveLength(1)
    expect(running[0].macroName).toBe('capture')
    // Named by host, so a warning can say which box rather than a session id.
    expect(running[0].profileName).toBe('test')
    expect(manager.isSessionBusy(session.id)).toBe(true)

    manager.resumeMacro(session.id)
    await run

    expect(manager.listRunningMacros()).toEqual([])
    expect(manager.isSessionBusy(session.id)).toBe(false)
  })

  it('releases the lock when a run fails, not just when it finishes', async () => {
    const { session } = makeFakeSession()
    withSession(manager, session)

    // An expect with no pattern throws inside the engine.
    const failed = await manager.runMacro(session.id, macro('broken', [{ type: 'expect' }]), {})
    expect(failed.success).toBe(false)

    // A lock left behind by a failure would strand the host forever.
    expect(manager.isSessionBusy(session.id)).toBe(false)

    const after = await manager.runMacro(
      session.id,
      macro('after', [{ type: 'send', text: 'uptime', appendEnter: true }]),
      {}
    )
    expect(after.success).toBe(true)
  })

  it('frees the lock when the session is closed mid-run', async () => {
    const { session } = makeFakeSession()
    withSession(manager, session)

    const run = manager.runMacro(session.id, macro('capture', [{ type: 'pause' }]), {})
    await new Promise((resolve) => setImmediate(resolve))
    expect(manager.isSessionBusy(session.id)).toBe(true)

    // Closing takes the shell away; the lock must not outlive it, or the id
    // stays "busy" forever and the warnings name a host that is long gone.
    manager.closeSession(session.id)
    expect(manager.isSessionBusy(session.id)).toBe(false)
    expect(manager.listRunningMacros()).toEqual([])

    manager.cancelMacro(session.id)
    await run
  })
})

/**
 * Call-and-return (Nathan, 2026-11-05: "if I send it to another button and
 * have something after it it doesn't return to the original button").
 *
 * The caller's remaining steps must run once the called button finishes, at
 * any depth and whichever block the call sits in.
 */
describe('callMacro returns to the caller', () => {
  let manager: SSHManager

  beforeEach(() => {
    manager = new SSHManager('/tmp/logs')
  })

  const resolverFor = (...macros: Macro[]) => ({
    getMacro: (id: string) => macros.find((m) => m.id === id) ?? null,
    listMacrosInSet: (setId: string) => macros.filter((m) => m.setId === setId),
  })

  it('runs the caller’s steps after the called button, in order', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)
    const child = macro('child', [{ type: 'send', text: 'c1' }, { type: 'send', text: 'c2' }])
    manager.setMacroResolver(resolverFor(child))

    const result = await manager.runMacro(
      session.id,
      macro('parent', [
        { type: 'send', text: 'p1' },
        { type: 'callMacro', targetMacroId: 'child' },
        { type: 'send', text: 'p2' },
        { type: 'send', text: 'p3' },
      ]),
      {}
    )

    expect(result.success).toBe(true)
    expect(written).toEqual(['p1', 'c1', 'c2', 'p2', 'p3'])
  })

  it('returns through nested calls (A → B → C) back to each caller', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)
    const c = macro('c', [{ type: 'send', text: 'c' }])
    const b = macro('b', [
      { type: 'send', text: 'b-before' },
      { type: 'callMacro', targetMacroId: 'c' },
      { type: 'send', text: 'b-after' },
    ])
    manager.setMacroResolver(resolverFor(b, c))

    const result = await manager.runMacro(
      session.id,
      macro('a', [
        { type: 'callMacro', targetMacroId: 'b' },
        { type: 'send', text: 'a-after' },
      ]),
      {}
    )

    expect(result.success).toBe(true)
    expect(written).toEqual(['b-before', 'c', 'b-after', 'a-after'])
  })

  it('calls the same button twice in a row and returns both times', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)
    manager.setMacroResolver(resolverFor(macro('child', [{ type: 'send', text: 'c' }])))

    await manager.runMacro(
      session.id,
      macro('parent', [
        { type: 'callMacro', targetMacroId: 'child' },
        { type: 'send', text: 'between' },
        { type: 'callMacro', targetMacroId: 'child' },
        { type: 'send', text: 'end' },
      ]),
      {}
    )

    expect(written).toEqual(['c', 'between', 'c', 'end'])
  })

  it('returns when the call sits inside an if branch', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)
    manager.setMacroResolver(resolverFor(macro('child', [{ type: 'send', text: 'c' }])))

    const run = manager.runMacro(
      session.id,
      macro('parent', [
        {
          type: 'if',
          pattern: 'ready',
          timeoutMs: 500,
          thenSteps: [
            { type: 'callMacro', targetMacroId: 'child' },
            { type: 'send', text: 'then-after' },
          ] as MacroStep[],
        },
        { type: 'send', text: 'parent-after' },
      ]),
      {}
    )
    await new Promise((resolve) => setImmediate(resolve))
    session.emit('output', 'ready')

    expect((await run).success).toBe(true)
    expect(written).toEqual(['c', 'then-after', 'parent-after'])
  })

  it('returns after a callSet', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)
    manager.setMacroResolver(
      resolverFor(
        macro('m1', [{ type: 'send', text: 'm1' }], { setId: 'other' }),
        macro('m2', [{ type: 'send', text: 'm2' }], { setId: 'other' })
      )
    )

    await manager.runMacro(
      session.id,
      macro('parent', [
        { type: 'callSet', targetSetId: 'other' },
        { type: 'send', text: 'after-set' },
      ]),
      {}
    )

    expect(written).toEqual(['m1', 'm2', 'after-set'])
  })

  it('names the called button and step when a step inside it fails', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)
    const child = macro('SVN UP', [
      { type: 'send', text: 'svn up' },
      { type: 'expect', pattern: "'server':", timeoutMs: 20 },
    ])
    manager.setMacroResolver(resolverFor(child))

    const result = await manager.runMacro(
      session.id,
      macro('Update', [
        { type: 'callMacro', targetMacroId: 'SVN UP' },
        { type: 'send', text: 'reload' },
      ]),
      {}
    )

    // The failure aborts the run — that is what stops the caller's own steps.
    expect(result.success).toBe(false)
    expect(result.error).toBe(
      "in called button \"SVN UP\", step 2: Timeout waiting for pattern: 'server':"
    )
    expect(written).toEqual(['svn up'])
  })

  it('matches a prompt pattern even when the prompt ends in escape codes', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)

    const run = manager.runMacro(
      session.id,
      macro('prompt', [
        { type: 'expect', pattern: '#\\s*$', timeoutMs: 500 },
        { type: 'send', text: 'reload' },
      ]),
      {}
    )
    await new Promise((resolve) => setImmediate(resolve))
    session.emit('output', 'At revision 12.\r\n\u001b[01;31mroot@lb\u001b[00m:/etc/haproxy# \u001b[?2004h')

    expect((await run).success).toBe(true)
    expect(written).toEqual(['reload'])
  })

  it('refuses a button that calls itself instead of looping', async () => {
    const { session, written } = makeFakeSession()
    withSession(manager, session)
    const loop = macro('loop', [
      { type: 'send', text: 'x' },
      { type: 'callMacro', targetMacroId: 'loop' },
    ])
    manager.setMacroResolver(resolverFor(loop))

    const result = await manager.runMacro(session.id, loop, {})
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/Recursive macro call/)
    expect(written).toEqual(['x'])
  })
})
