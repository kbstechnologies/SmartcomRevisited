/**
 * The font stack handed to xterm.
 *
 * The setting stores one family name ("JetBrains Mono", "Consolas", ...), and
 * none of them is bundled with the app. Given a bare name that is not
 * installed, Chromium falls back to its default *proportional* font, and xterm
 * then measures a grid that the glyphs do not fit: full-screen programs such
 * as sngrep, htop or vim draw their borders through the middle of the text.
 *
 * Saving the Settings dialog writes the schema default, 'JetBrains Mono', even
 * when the user never touched the font, so this bit anyone on a machine
 * without it. Always ending on monospace families keeps the grid true whatever
 * is or is not installed.
 */
export const TERMINAL_FONT_FALLBACK = [
  'Cascadia Mono',
  'Consolas',
  'Menlo',
  'Monaco',
  'Ubuntu Mono',
  'DejaVu Sans Mono',
  'Liberation Mono',
  'Courier New',
  'monospace',
]

/** Single words (and the generic `monospace`) need no quotes; names with spaces do. */
const quote = (family: string) => (/^[\w-]+$/.test(family) ? family : `"${family}"`)

export function terminalFontStack(setting?: string | null): string {
  const chosen = (setting ?? '')
    .split(',')
    .map((part) => part.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)
  const preferred = chosen.length > 0 ? chosen : ['JetBrains Mono']

  const seen = new Set<string>()
  return [...preferred, ...TERMINAL_FONT_FALLBACK]
    .filter((family) => {
      const key = family.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .map(quote)
    .join(', ')
}
