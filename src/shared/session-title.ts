/**
 * "Set title" button step (requested 2026-12-15).
 *
 * A button can rename the tab of the session it runs on — "UPGRADING",
 * "{{HOSTNAME}} — maintenance", the serial number it just read off the device.
 * The new title is for that open session only: the saved connection keeps its
 * name, and the title is gone when the tab is closed. An empty title puts the
 * tab back to the connection's name.
 *
 * It is an ordinary step, not session control: it runs inside the shell's own
 * flow, so it works inside If / Repeat / For each and in called buttons, it can
 * use `{{variables}}` the button collected, and under broadcast every session
 * gets its own value.
 */

/** Long enough for a hostname plus a note; short enough to stay a tab label. */
export const MAX_SESSION_TITLE = 80

/**
 * Cleans a title before it reaches a tab: control characters (an escape
 * sequence pasted from a terminal, a captured line ending) are dropped,
 * whitespace runs collapse, and the result is capped. Returns undefined when
 * nothing is left, which means "back to the connection's name".
 */
export function normalizeSessionTitle(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  return cleaned.length > MAX_SESSION_TITLE ? `${cleaned.slice(0, MAX_SESSION_TITLE - 1)}…` : cleaned
}

/** What a tab shows: the title a button set, else the connection's name. */
export function sessionLabel(session: { profileName: string; title?: string | null }): string {
  return session.title || session.profileName
}
