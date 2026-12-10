import { describe, expect, it } from 'vitest'
import {
  findNestedSessionControl,
  hasSessionControl,
  opensOwnHosts,
  planButtonRun,
  resolveOpenTarget,
  runButtonWithSessionControl,
  type SessionControlDeps,
} from './session-control'
import { remapBundle } from './button-sets'
import { BUTTON_SET_FORMAT, ButtonSetBundleSchema, MacroSchema, MacroStepSchema } from './types'
import type { MacroStep } from './types'

const step = (input: Record<string, unknown>): MacroStep => MacroStepSchema.parse(input)

const profiles = [
  { id: 'p-web1', name: 'web1', groupId: 'g-web' },
  { id: 'p-web2', name: 'web2', groupId: 'g-web' },
  { id: 'p-db', name: 'db1', groupId: 'g-db' },
]
const groups = [
  { id: 'g-web', name: 'Web servers' },
  { id: 'g-db', name: 'Databases' },
  { id: 'g-empty', name: 'Empty' },
]

/** Fake window: sessions, broadcast switch and a log of what ran where. */
function fakeWindow(options: { failProfiles?: string[]; existing?: string[]; failRunOn?: string[]; exitOn?: number } = {}) {
  const sessions: Array<{ id: string; profileName: string; status: string }> = (options.existing ?? []).map(
    (name) => ({ id: `s-${name}`, profileName: name, status: 'connected' })
  )
  let active: string | null = sessions[0]?.id ?? null
  let broadcast = false
  const ran: Array<{ sessionId: string; from: number; to: number }> = []
  const events: string[] = []

  const deps: SessionControlDeps = {
    profiles,
    groups,
    openProfiles: async (ids) =>
      ids.map((id) => {
        const profile = profiles.find((p) => p.id === id)!
        const sessionId = `s-${profile.name}`
        sessions.push({
          id: sessionId,
          profileName: profile.name,
          status: options.failProfiles?.includes(id) ? 'error' : 'connected',
        })
        events.push(`open ${profile.name}`)
        return { profileId: id, profileName: profile.name, sessionId }
      }),
    waitConnected: async (ids) => ({
      connected: ids.filter((id) => sessions.find((s) => s.id === id)?.status === 'connected'),
      failed: ids
        .filter((id) => sessions.find((s) => s.id === id)?.status !== 'connected')
        .map((sessionId) => ({ sessionId, error: 'Authentication failed' })),
    }),
    setBroadcast: (on) => {
      broadcast = on
      events.push(`broadcast ${on ? 'on' : 'off'}`)
    },
    focus: (id) => {
      active = id
    },
    connectedSessions: () => sessions.filter((s) => s.status === 'connected'),
    activeSessionId: () => active,
    broadcastOn: () => broadcast,
    runSteps: async (sessionId, from, to) => {
      ran.push({ sessionId, from, to })
      if (options.failRunOn?.includes(sessionId)) return { success: false, error: 'Timed out' }
      return { success: true, exited: options.exitOn === from }
    },
  }
  return { deps, ran, events, isBroadcast: () => broadcast }
}

const updateWebServers = [
  step({ type: 'openGroup', targetGroupId: 'g-web', targetName: 'Web servers' }),
  step({ type: 'broadcast', broadcastOn: true }),
  step({ type: 'send', text: 'apt update', appendEnter: true }),
  step({ type: 'expect', pattern: '\\$ $' }),
  step({ type: 'broadcast', broadcastOn: false }),
]

describe('planButtonRun', () => {
  it('splits control steps from the stretches between them', () => {
    expect(planButtonRun(updateWebServers).map((item) => (item.kind === 'steps' ? `${item.from}-${item.to}` : item.step.type))).toEqual([
      'openGroup',
      'broadcast',
      '2-4',
      'broadcast',
    ])
  })

  it('leaves an ordinary button as one stretch', () => {
    const steps = [step({ type: 'send', text: 'ls' }), step({ type: 'delay' })]
    expect(planButtonRun(steps)).toEqual([{ kind: 'steps', from: 0, to: 2 }])
    expect(hasSessionControl({ steps })).toBe(false)
  })
})

describe('opensOwnHosts', () => {
  it('is true when the button opens a host or group before sending anything', () => {
    expect(opensOwnHosts({ steps: updateWebServers })).toBe(true)
    expect(opensOwnHosts({ steps: [step({ type: 'openHost' }), step({ type: 'send', text: 'ls' })] })).toBe(true)
  })

  it('looks past a leading Broadcast switch', () => {
    const steps = [step({ type: 'broadcast', broadcastOn: true }), step({ type: 'openGroup' })]
    expect(opensOwnHosts({ steps })).toBe(true)
  })

  it('is false when the button sends before it opens anything, or never opens', () => {
    expect(opensOwnHosts({ steps: [step({ type: 'send', text: 'ls' }), step({ type: 'openHost' })] })).toBe(false)
    expect(opensOwnHosts({ steps: [step({ type: 'broadcast' }), step({ type: 'send', text: 'ls' })] })).toBe(false)
    expect(opensOwnHosts({ steps: [] })).toBe(false)
  })
})

describe('resolveOpenTarget', () => {
  it('finds a host by id, then by saved name', () => {
    expect(resolveOpenTarget(step({ type: 'openHost', targetProfileId: 'p-db' }), profiles, groups)).toEqual({ profileIds: ['p-db'], label: 'db1' })
    expect(resolveOpenTarget(step({ type: 'openHost', targetProfileId: 'other-pc-id', targetName: 'web2' }), profiles, groups)).toEqual({ profileIds: ['p-web2'], label: 'web2' })
  })

  it('opens every member of a group', () => {
    expect(resolveOpenTarget(step({ type: 'openGroup', targetGroupId: 'g-web' }), profiles, groups)).toEqual({ profileIds: ['p-web1', 'p-web2'], label: 'Web servers' })
  })

  it('names a missing or empty target', () => {
    expect(resolveOpenTarget(step({ type: 'openHost', targetName: 'gone' }), profiles, groups)).toEqual({ error: 'Host not found: gone' })
    expect(resolveOpenTarget(step({ type: 'openGroup', targetGroupId: 'g-empty' }), profiles, groups)).toEqual({ error: 'Host group "Empty" has no connections' })
  })
})

describe('runButtonWithSessionControl', () => {
  it('open group → broadcast on → steps run on every opened host → broadcast off', async () => {
    const win = fakeWindow()
    const result = await runButtonWithSessionControl({ name: 'Update web', steps: updateWebServers }, win.deps)
    expect(result).toEqual({ success: true, opened: ['s-web1', 's-web2'] })
    expect(win.ran).toEqual([
      { sessionId: 's-web1', from: 2, to: 4 },
      { sessionId: 's-web2', from: 2, to: 4 },
    ])
    expect(win.events).toEqual(['open web1', 'open web2', 'broadcast on', 'broadcast off'])
    expect(win.isBroadcast()).toBe(false)
  })

  it('does not type into unrelated sessions that were already open', async () => {
    const win = fakeWindow({ existing: ['db-prod'] })
    await runButtonWithSessionControl({ name: 'Update web', steps: updateWebServers }, win.deps)
    expect(win.ran.map((r) => r.sessionId)).not.toContain('s-db-prod')
  })

  it('without broadcast, runs on the host it just opened', async () => {
    const win = fakeWindow({ existing: ['other'] })
    const steps = [step({ type: 'openHost', targetProfileId: 'p-db' }), step({ type: 'send', text: 'uptime' })]
    await runButtonWithSessionControl({ name: 'DB uptime', steps }, win.deps)
    expect(win.ran).toEqual([{ sessionId: 's-db1', from: 1, to: 2 }])
  })

  it('stops with a clear error when a host fails to connect', async () => {
    const win = fakeWindow({ failProfiles: ['p-web2'] })
    const result = await runButtonWithSessionControl({ name: 'Update web', steps: updateWebServers }, win.deps)
    expect(result.success).toBe(false)
    expect(result.error).toContain('web2: Authentication failed')
    expect(win.ran).toEqual([])
  })

  it('"keep going" carries on with the hosts that did connect', async () => {
    const win = fakeWindow({ failProfiles: ['p-web2'] })
    const steps = [{ ...updateWebServers[0], continueOnError: true }, ...updateWebServers.slice(1)]
    const result = await runButtonWithSessionControl({ name: 'Update web', steps }, win.deps)
    expect(result.success).toBe(true)
    expect(win.ran.map((r) => r.sessionId)).toEqual(['s-web1'])
  })

  it('stops when a missing host is named', async () => {
    const win = fakeWindow()
    const steps = [step({ type: 'openHost', targetName: 'gone' }), step({ type: 'send', text: 'x' })]
    const result = await runButtonWithSessionControl({ name: 'B', steps }, win.deps)
    expect(result).toEqual({ success: false, error: 'Host not found: gone', opened: [] })
    expect(win.ran).toEqual([])
  })

  it('reports which host a stretch failed on and stops', async () => {
    const win = fakeWindow({ failRunOn: ['s-web2'] })
    const steps = [...updateWebServers, step({ type: 'send', text: 'reboot' })]
    const result = await runButtonWithSessionControl({ name: 'Update web', steps }, win.deps)
    expect(result.success).toBe(false)
    expect(result.error).toBe('Update web failed on web2 (Timed out)')
    expect(win.ran.some((r) => r.from === 5)).toBe(false)
  })

  it('an Exit in one stretch ends the whole button', async () => {
    const win = fakeWindow({ exitOn: 2 })
    const steps = [...updateWebServers, step({ type: 'send', text: 'reboot' })]
    await runButtonWithSessionControl({ name: 'Update web', steps }, win.deps)
    expect(win.ran.some((r) => r.from === 5)).toBe(false)
  })

  it('refuses session control nested in a branch', async () => {
    const steps = [step({ type: 'if', pattern: 'x', thenSteps: [{ type: 'broadcast' }] })]
    expect(findNestedSessionControl(steps)).toContain('top level')
    const win = fakeWindow({ existing: ['a'] })
    const result = await runButtonWithSessionControl({ name: 'B', steps }, win.deps)
    expect(result.success).toBe(false)
    expect(win.ran).toEqual([])
  })
})

describe('button sets keep host references', () => {
  it('export/import keeps the host and group ids and names', () => {
    const bundle = ButtonSetBundleSchema.parse({
      format: BUTTON_SET_FORMAT,
      version: 1,
      sets: [{ id: 'set-a', name: 'Ops' }],
      macros: [MacroSchema.parse({ id: 'm1', setId: 'set-a', name: 'Update web', steps: updateWebServers })],
    })
    let n = 0
    const out = remapBundle(bundle, { newId: () => `new-${++n}`, isSetNameTaken: () => false })
    expect(out.macros[0].steps[0]).toMatchObject({ type: 'openGroup', targetGroupId: 'g-web', targetName: 'Web servers' })
    expect(out.macros[0].steps[1]).toMatchObject({ type: 'broadcast', broadcastOn: true })
  })
})
