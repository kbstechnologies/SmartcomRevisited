import type { Macro } from '@shared/types'
import { runButtonWithSessionControl, type SessionControlResult } from '@shared/session-control'
import { useStore } from '../store/useStore'

/**
 * Runs a button that has Open host / Open host group / Broadcast steps, wired
 * to the live store. The logic lives in `session-control.ts`, where it is
 * tested without a window.
 */
export function runSessionControlButton(
  macro: Macro,
  variables: Record<string, string>,
  onStatus?: (message: string) => void
): Promise<SessionControlResult> {
  const store = () => useStore.getState()

  return runButtonWithSessionControl(macro, {
    profiles: store().profiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      groupId: profile.groupId,
    })),
    groups: store().connectionGroups.map((group) => ({ id: group.id, name: group.name })),
    openProfiles: (profileIds) => store().openSessions(profileIds),
    waitConnected: (sessionIds, timeoutMs) => waitConnected(sessionIds, timeoutMs),
    setBroadcast: (on) => store().setBroadcastInput(on),
    focus: (sessionId) => store().setActiveSession(sessionId),
    connectedSessions: () =>
      store()
        .sessions.filter((session) => session.status === 'connected')
        .map((session) => ({ id: session.id, profileName: session.profileName })),
    activeSessionId: () => store().activeSessionId,
    broadcastOn: () => store().broadcastInput,
    runSteps: (sessionId, fromStep, toStep) =>
      store().runMacro({ macroId: macro.id!, sessionId, variables, fromStep, toStep }),
    onStatus,
  })
}

/** Polls the session list until each session is connected or has failed. */
async function waitConnected(
  sessionIds: string[],
  timeoutMs: number
): Promise<{ connected: string[]; failed: Array<{ sessionId: string; error: string }> }> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    await useStore.getState().loadSessions()
    const sessions = useStore.getState().sessions
    const connected: string[] = []
    const failed: Array<{ sessionId: string; error: string }> = []
    let pending = false

    for (const id of sessionIds) {
      const session = sessions.find((item) => item.id === id)
      if (!session) failed.push({ sessionId: id, error: 'session closed' })
      else if (session.status === 'connected') connected.push(id)
      else if (session.status === 'connecting') pending = true
      else failed.push({ sessionId: id, error: session.error || session.status })
    }

    if (!pending) return { connected, failed }
    if (Date.now() >= deadline) {
      const waiting = sessionIds.filter((id) => !connected.includes(id) && !failed.some((f) => f.sessionId === id))
      return {
        connected,
        failed: [...failed, ...waiting.map((sessionId) => ({ sessionId, error: `not connected after ${Math.round(timeoutMs / 1000)}s` }))],
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}
