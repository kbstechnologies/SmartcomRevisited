/**
 * Lets another panel hand the keyboard to a terminal.
 *
 * The scratch pad's Insert and Send put text in front of the shell and then
 * left focus on the button that was pressed — so the caret was nowhere to be
 * seen, typing went nowhere, and the Enter the pad told you to press clicked
 * Insert a second time. Each Terminal registers how to focus itself here, by
 * session, and the pad gives the keyboard to the session it just wrote to.
 */
const focusers = new Map<string, () => void>()

export function registerTerminalFocus(sessionId: string, focus: () => void): () => void {
  focusers.set(sessionId, focus)
  return () => {
    // A remount registers before the old instance unregisters; only remove our own.
    if (focusers.get(sessionId) === focus) focusers.delete(sessionId)
  }
}

/** True when a terminal for the session was on screen to take focus. */
export function focusTerminal(sessionId: string | null | undefined): boolean {
  if (!sessionId) return false
  const focus = focusers.get(sessionId)
  if (!focus) return false
  focus()
  return true
}
