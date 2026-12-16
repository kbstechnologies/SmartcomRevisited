/**
 * `{{secret:NAME}}` — a reference to an entry in the password manager.
 *
 * The password manager keeps named secrets (a sudo password, a device enable
 * secret, a shared login) encrypted by the OS keystore. Anywhere a button or a
 * connection needs one, it names the entry instead of holding the value:
 *
 *   - a button step:          `{{secret:SUDO_NKIRK}}`
 *   - a connection password:  `{{secret:CORE_ADMIN}}`
 *
 * Three rules this module exists to enforce:
 *
 *  1. **Resolved at the last moment.** The reference is swapped for the value
 *     only when the bytes are about to be written to the shell or handed to the
 *     SSH client. Everything recorded before or after that — the audit log's
 *     command list, the button editor, exports, cloud sync of buttons — sees
 *     the reference, never the value.
 *
 *  2. **A missing entry is an error, never a literal.** Typing the text
 *     `{{secret:TYPO}}` at a sudo prompt is a failed authentication that looks
 *     like a wrong password, against an account that may lock out. So the step
 *     is refused before anything is sent, naming the entry.
 *
 *  3. **Distinct from globals.** `{{NAME}}` reads the plain-text globals file;
 *     `{{secret:NAME}}` never does. `interpolate()` does not match the colon
 *     form, so the two cannot be confused and a global can never shadow a
 *     secret.
 */

/** Entry names: what a person would type, safe inside `{{secret:…}}`. */
export const SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/

const SECRET_REF = /\{\{\s*secret:([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g

export function isValidSecretName(name: string): boolean {
  return SECRET_NAME_PATTERN.test(name)
}

/** The reference text for an entry, as a button or connection should hold it. */
export function secretRef(name: string): string {
  return `{{secret:${name}}}`
}

/**
 * The entry name when `text` is nothing but one reference (surrounding spaces
 * allowed), else null. This is how a connection's password box is shown as a
 * pick from the password-manager list rather than as typed text.
 */
export function singleSecretRef(text: string | null | undefined): string | null {
  const match = /^\s*\{\{\s*secret:([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}\s*$/.exec(text ?? '')
  return match ? match[1] : null
}

/** Entry names `text` refers to, in order of first appearance. */
export function referencedSecrets(text: string): string[] {
  const found = new Set<string>()
  for (const match of (text ?? '').matchAll(SECRET_REF)) found.add(match[1])
  return [...found]
}

export function hasSecretRefs(text: string): boolean {
  return referencedSecrets(text).length > 0
}

export class MissingSecretError extends Error {
  constructor(readonly missing: string[], where: string) {
    const list = missing.map(secretRef).join(', ')
    super(
      `${where} refers to ${list}, which ${
        missing.length === 1 ? 'is' : 'are'
      } not in the password manager. Add ${
        missing.length === 1 ? 'it' : 'them'
      } there, or edit the ${where.toLowerCase()}.`
    )
    this.name = 'MissingSecretError'
  }
}

/**
 * Substitutes every `{{secret:NAME}}` from `values`, or throws naming the
 * entries that are missing. `where` is for the message alone ("Button step",
 * "Password").
 */
export function resolveSecretRefs(
  text: string,
  values: Record<string, string>,
  where = 'This text'
): string {
  const source = text ?? ''
  const missing = referencedSecrets(source).filter(
    (name) => !Object.prototype.hasOwnProperty.call(values, name)
  )
  if (missing.length > 0) throw new MissingSecretError(missing, where)
  return source.replace(SECRET_REF, (_match, name: string) => values[name])
}

/**
 * Replaces any occurrence of a known secret value in `text` with its reference.
 *
 * Belt and braces for anything that is recorded after resolution (a stderr
 * snippet, an error message that quotes what was sent). Values shorter than
 * four characters are skipped: masking every "a" in a log would destroy it and
 * protect nothing.
 */
export function maskSecretValues(text: string, values: Record<string, string>): string {
  let out = text ?? ''
  const entries = Object.entries(values)
    .filter(([, value]) => typeof value === 'string' && value.length >= 4)
    // Longest first, so a secret that contains another is masked whole.
    .sort((a, b) => b[1].length - a[1].length)
  for (const [name, value] of entries) {
    out = out.split(value).join(secretRef(name))
  }
  return out
}
