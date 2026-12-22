/** Takes secrets out of text before it is kept or shown to anything but its owner. */

const HIDDEN = '[hidden]'

const RULES: Array<[RegExp, string]> = [
  [
    /-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(-----END \1-----|$)/g,
    `-----BEGIN $1----- ${HIDDEN}`,
  ],
  // Addresses that carry a sign-in.
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*):[^\s@/]+@/gi, `$1:${HIDDEN}@`],
  [/\b(authorization\s*[:=]\s*["']?(?:bearer|basic|token)\s+)[^\s"']+/gi, `$1${HIDDEN}`],
  [/\b(bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, `$1${HIDDEN}`],
  // NAME=value and "name": "value". A space alone only counts after a flag:
  // "password authentication failed" hides nothing.
  [
    /((?:^|[\s"',;{&?-])[\w-]*(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)s?["']?\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;&]+)/gim,
    `$1${HIDDEN}`,
  ],
  [
    /(--?[\w-]*(?:password|passwd|passphrase|pwd|secret|token|api-?key|access-?key)\s+)("[^"\n]*"|'[^'\n]*'|[^\s"'-][^\s"']*)/gi,
    `$1${HIDDEN}`,
  ],
  [/\b(sshpass\s+-p\s*)("[^"]*"|'[^']*'|\S+)/g, `$1${HIDDEN}`],
  [/\b(mysql(?:dump|admin)?\b[^\n|;]*?\s-p)(?=\S)("[^"]*"|'[^']*'|\S+)/g, `$1${HIDDEN}`],
  // Keys with a shape of their own.
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, HIDDEN],
  [/\b(?:ghp|gho|ghs|github_pat|xox[abprs]|sk|pk|glpat)[-_][A-Za-z0-9_-]{16,}/g, HIDDEN],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, HIDDEN],
]

/** `known` are values that must go wherever they appear, whatever they look like. */
export function redact(text: string, known: string[] = []): string {
  let result = text
  // Longest first, so one that contains another goes whole.
  for (const value of [...known].sort((a, b) => b.length - a.length)) {
    if (value.length >= 3) result = result.split(value).join(HIDDEN)
  }
  for (const [pattern, replacement] of RULES) result = result.replace(pattern, replacement)
  return result
}
