import type { Macro, MacroStep, MacroStepType } from './types'

/**
 * Buttons that open hosts and switch broadcast (1.8.1).
 *
 * "Update all web servers": open the host group of web servers, turn broadcast
 * on, then run the rest of the button on every one of them. Opening a tab and
 * flipping the broadcast switch are window things, not shell things — the macro
 * engine in the main process runs inside one shell and cannot do either. So a
 * button is split here: the window runs the session-control steps itself and
 * hands each stretch of ordinary steps between them to the shells, using the
 * `fromStep` / `toStep` range on `macros:run`.
 *
 * Session-control steps are only allowed at the top level of a button. Inside
 * an `if`, a loop, or a called button they would have to pause one shell to
 * open another; the engine refuses them there with a clear error instead.
 */
export const SESSION_CONTROL_STEPS: readonly MacroStepType[] = ['openHost', 'openGroup', 'broadcast']

/** Default wait for a connection opened by a button. */
export const OPEN_TIMEOUT_MS = 30000

export function isSessionControlStep(step: Pick<MacroStep, 'type'>): boolean {
  return SESSION_CONTROL_STEPS.includes(step.type)
}

/** True when any top-level step is session control — the button needs this runner. */
export function hasSessionControl(macro: Pick<Macro, 'steps'>): boolean {
  return macro.steps.some(isSessionControlStep)
}

/**
 * True when the button connects its own hosts before it sends anything: the
 * first step that is not a Broadcast switch is Open host or Open host group.
 * Such a button can run with no session open, so the panel keeps it active.
 * A button that sends first still needs a session, and stays greyed out.
 */
export function opensOwnHosts(macro: Pick<Macro, 'steps'>): boolean {
  const first = macro.steps.find((step) => step.type !== 'broadcast')
  return first?.type === 'openHost' || first?.type === 'openGroup'
}

/**
 * A message naming the first session-control step that is nested inside a
 * branch or loop, or null when there is none.
 */
export function findNestedSessionControl(steps: MacroStep[]): string | null {
  const walk = (list: MacroStep[] | undefined, nested: boolean): string | null => {
    for (const step of list ?? []) {
      if (nested && isSessionControlStep(step)) {
        return `"${stepLabel(step)}" can only be used at the top level of a button, not inside "If", "Repeat" or "For each"`
      }
      const inner = walk(step.thenSteps, true) ?? walk(step.elseSteps, true)
      if (inner) return inner
    }
    return null
  }
  return walk(steps, false)
}

export function stepLabel(step: Pick<MacroStep, 'type' | 'targetName' | 'broadcastOn'>): string {
  switch (step.type) {
    case 'openHost':
      return `Open host ${step.targetName ?? ''}`.trim()
    case 'openGroup':
      return `Open host group ${step.targetName ?? ''}`.trim()
    case 'broadcast':
      return step.broadcastOn === false ? 'Broadcast off' : 'Broadcast on'
    default:
      return step.type
  }
}

export type ButtonPlanItem =
  | { kind: 'control'; index: number; step: MacroStep }
  | { kind: 'steps'; from: number; to: number }

/** Splits a button into session-control steps and the stretches between them. */
export function planButtonRun(steps: MacroStep[]): ButtonPlanItem[] {
  const plan: ButtonPlanItem[] = []
  let start = -1
  steps.forEach((step, index) => {
    if (isSessionControlStep(step)) {
      if (start >= 0) plan.push({ kind: 'steps', from: start, to: index })
      start = -1
      plan.push({ kind: 'control', index, step })
    } else if (start < 0) {
      start = index
    }
  })
  if (start >= 0) plan.push({ kind: 'steps', from: start, to: steps.length })
  return plan
}

export interface ControlProfile {
  id?: string
  name: string
  groupId?: string
}

export interface ControlGroup {
  id?: string
  name: string
}

/**
 * Which connections an `openHost` / `openGroup` step means. Id first; the saved
 * name is the fallback for a button imported or synced from another machine.
 */
export function resolveOpenTarget(
  step: MacroStep,
  profiles: ControlProfile[],
  groups: ControlGroup[]
): { profileIds: string[]; label: string } | { error: string } {
  if (step.type === 'openHost') {
    const profile =
      profiles.find((item) => step.targetProfileId && item.id === step.targetProfileId) ??
      profiles.find((item) => step.targetName && item.name === step.targetName)
    if (!profile?.id) {
      return { error: `Host not found: ${step.targetName || step.targetProfileId || '(none chosen)'}` }
    }
    return { profileIds: [profile.id], label: profile.name }
  }

  if (step.type === 'openGroup') {
    const group =
      groups.find((item) => step.targetGroupId && item.id === step.targetGroupId) ??
      groups.find((item) => step.targetName && item.name === step.targetName)
    if (!group?.id) {
      return { error: `Host group not found: ${step.targetName || step.targetGroupId || '(none chosen)'}` }
    }
    const members = profiles.filter((item) => item.groupId === group.id && item.id)
    if (members.length === 0) return { error: `Host group "${group.name}" has no connections` }
    return { profileIds: members.map((item) => item.id!), label: group.name }
  }

  return { error: `Not an open step: ${step.type}` }
}

export interface ControlTarget {
  id: string
  profileName: string
}

export interface OpenOutcome {
  profileId: string
  profileName?: string
  sessionId?: string
  error?: string
}

export interface SessionControlDeps {
  profiles: ControlProfile[]
  groups: ControlGroup[]
  openProfiles: (profileIds: string[]) => Promise<OpenOutcome[]>
  /** Resolves once every session is connected or has failed, or the timeout passes. */
  waitConnected: (
    sessionIds: string[],
    timeoutMs: number
  ) => Promise<{ connected: string[]; failed: Array<{ sessionId: string; error: string }> }>
  setBroadcast: (on: boolean) => void
  /** Bring a session to the front: the target while broadcast is off. */
  focus: (sessionId: string) => void
  /** Connected sessions and the one in front, read fresh at each stretch. */
  connectedSessions: () => ControlTarget[]
  activeSessionId: () => string | null
  broadcastOn: () => boolean
  runSteps: (
    sessionId: string,
    fromStep: number,
    toStep: number
  ) => Promise<{ success: boolean; error?: string; exited?: boolean }>
  onStatus?: (message: string) => void
}

export interface SessionControlResult {
  success: boolean
  error?: string
  /** Sessions the button opened. */
  opened: string[]
}

/**
 * Runs a button that has session-control steps.
 *
 * Targets for each stretch of ordinary steps follow the broadcast switch, with
 * one safety rule: once the button has opened hosts, "broadcast on" means the
 * hosts this button opened, not every session that happens to be connected —
 * "update all web servers" must not also type into the database box someone
 * left open in another tab. A button that opened nothing broadcasts the normal
 * way, to every connected session.
 */
export async function runButtonWithSessionControl(
  macro: Pick<Macro, 'name' | 'steps'>,
  deps: SessionControlDeps
): Promise<SessionControlResult> {
  const opened: string[] = []

  const nested = findNestedSessionControl(macro.steps)
  if (nested) return { success: false, error: nested, opened }

  for (const item of planButtonRun(macro.steps)) {
    if (item.kind === 'control') {
      const { step } = item
      if (step.type === 'broadcast') {
        deps.setBroadcast(step.broadcastOn !== false)
        continue
      }

      const target = resolveOpenTarget(step, deps.profiles, deps.groups)
      if ('error' in target) return { success: false, error: target.error, opened }

      deps.onStatus?.(`${macro.name}: opening ${target.label}...`)
      const outcomes = await deps.openProfiles(target.profileIds)
      const started = outcomes.filter((outcome) => outcome.sessionId).map((outcome) => outcome.sessionId!)
      const openErrors = outcomes
        .filter((outcome) => !outcome.sessionId)
        .map((outcome) => `${outcome.profileName ?? outcome.profileId}: ${outcome.error ?? 'could not open'}`)

      const waited = await deps.waitConnected(started, step.timeoutMs ?? OPEN_TIMEOUT_MS)
      opened.push(...waited.connected)

      const names = new Map(outcomes.map((outcome) => [outcome.sessionId, outcome.profileName ?? outcome.profileId]))
      const failures = [
        ...openErrors,
        ...waited.failed.map((failure) => `${names.get(failure.sessionId) ?? failure.sessionId}: ${failure.error}`),
      ]

      if (failures.length > 0 && !(step.continueOnError && waited.connected.length > 0)) {
        return {
          success: false,
          error: `${stepLabel({ ...step, targetName: target.label })} failed — ${failures.join('; ')}`,
          opened,
        }
      }
      if (waited.connected.length > 0) deps.focus(waited.connected[0])
      continue
    }

    const connected = deps.connectedSessions()
    let targets: ControlTarget[]
    if (deps.broadcastOn()) {
      targets =
        opened.length > 0 ? connected.filter((session) => opened.includes(session.id)) : connected
    } else {
      const active = deps.activeSessionId()
      targets = connected.filter((session) => session.id === active)
    }
    if (targets.length === 0) {
      return { success: false, error: `${macro.name}: no connected session to run on`, opened }
    }

    const results = await Promise.all(
      targets.map((target) =>
        deps.runSteps(target.id, item.from, item.to).then((result) => ({ target, result }))
      )
    )
    const failed = results.filter(({ result }) => !result.success)
    if (failed.length > 0) {
      return {
        success: false,
        error: `${macro.name} failed on ${failed
          .map(({ target, result }) => `${target.profileName} (${result.error ?? 'error'})`)
          .join(', ')}`,
        opened,
      }
    }
    // An Exit in any stretch ends the whole button, as it would without the split.
    if (results.some(({ result }) => result.exited)) break
  }

  return { success: true, opened }
}
