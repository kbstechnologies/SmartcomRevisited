/**
 * Records what the operator types into a session, and the prompt each line was
 * typed at, so a button can be built from it (Record → stop → edit → save).
 *
 * Fed from the same two places as `commandLine.ts`: `recordKeystrokes` from
 * xterm's `onData` and `recordOutput` from the output path. Both are no-ops for
 * a session that is not recording, so the cost on the hot paths when nobody is
 * recording is one Map lookup.
 *
 * ## Passwords are never recorded
 *
 * When the prompt on screen looks like a request for a secret, the characters
 * typed are dropped as they arrive — they never enter the buffer — and the
 * entry is marked `secret`. `buildRecordedSteps` turns such an entry into
 * `send {{secret:?}}`, which the editor refuses to save until a saved password
 * is picked for it (see `hasUnpickedSecret`). The typed value is not held
 * anywhere in this module at any point.
 *
 * Saving stays a human action: this only produces a draft for the editor.
 */
import { MacroStepSchema, type MacroStep } from '@shared/types'

/** One line the operator submitted with Enter. */
export interface RecordedEntry {
  /** The last non-empty line on screen when the operator started typing. */
  prompt: string
  /** What was typed. Always empty for a `secret` entry. */
  line: string
  /** The prompt was asking for a secret; the typed value was discarded. */
  secret: boolean
  /** History recall, tab completion or cursor keys were used: check this line. */
  edited: boolean
}

/** Placeholder for a password the operator still has to choose in the editor. */
export const UNPICKED_SECRET = '{{secret:?}}'

/** How long a recorded `expect` waits for its prompt. */
export const RECORDED_EXPECT_TIMEOUT_MS = 10_000

/** Same heuristic as `commandLine.ts`: a prompt asking for something secret. */
const SECRET_PROMPT = /(?:password|passphrase|passcode|secret|token|pin)[^\n]{0,60}:\s*$/i

const TAIL = 512
const MAX_PROMPT = 200
const MAX_LINE = 4096
const ESC = String.fromCharCode(0x1b)
/* eslint-disable no-control-regex -- stripping control sequences is the point */
const ANSI = new RegExp(
  '\\u001b(?:\\][\\s\\S]*?(?:\\u0007|\\u001b\\\\)|\\[[0-9;?]*[ -/]*[@-~]|[ -/]+[0-~]|[@-Z\\\\-_])',
  'g'
)
const CONTROL = new RegExp('[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]', 'g')
/* eslint-enable no-control-regex */

interface Recording {
  entries: RecordedEntry[]
  outputTail: string
  line: string
  /** Prompt captured when the current line's first key was pressed. */
  prompt: string | null
  secret: boolean
  edited: boolean
}

const recordings = new Map<string, Recording>()
type Listener = (recording: boolean, count: number) => void
const listeners = new Map<string, Set<Listener>>()

function publish(sessionId: string): void {
  const rec = recordings.get(sessionId)
  listeners.get(sessionId)?.forEach((fn) => fn(!!rec, rec ? rec.entries.length : 0))
}

/** The last non-empty line of some terminal output, escapes and controls removed. */
export function lastScreenLine(output: string): string {
  const clean = output.replace(ANSI, '').replace(/\r(?!\n)/g, '\n').replace(CONTROL, '')
  const lines = clean.split('\n').map((l) => l.replace(/\s+$/, ''))
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].trim()) return lines[i].trim().slice(-MAX_PROMPT)
  }
  return ''
}

export function isSecretPrompt(prompt: string): boolean {
  return SECRET_PROMPT.test(prompt)
}

const screenReaders = new Map<string, () => string>()

/**
 * Lets the terminal for a session say what is on screen now, so a recording
 * started mid-session knows the prompt the first line is typed at. Returns the
 * unregister function.
 */
export function registerScreenReader(sessionId: string, read: () => string): () => void {
  screenReaders.set(sessionId, read)
  return () => {
    if (screenReaders.get(sessionId) === read) screenReaders.delete(sessionId)
  }
}

/** What the session's terminal has on screen, or '' when none is mounted. */
export function readScreen(sessionId: string): string {
  try {
    return screenReaders.get(sessionId)?.() ?? ''
  } catch {
    return ''
  }
}

/**
 * Starts recording a session. `screenTail` is what is on screen now (the last
 * few lines), so the first line typed has a prompt to wait for.
 */
export function startRecording(sessionId: string, screenTail = ''): void {
  recordings.set(sessionId, {
    entries: [],
    outputTail: screenTail.slice(-TAIL),
    line: '',
    prompt: null,
    secret: false,
    edited: false,
  })
  publish(sessionId)
}

export function isRecording(sessionId: string): boolean {
  return recordings.has(sessionId)
}

/** Stops recording and returns what was captured. A half-typed line is dropped. */
export function stopRecording(sessionId: string): RecordedEntry[] {
  const rec = recordings.get(sessionId)
  recordings.delete(sessionId)
  publish(sessionId)
  return rec ? rec.entries : []
}

export function subscribeToRecording(sessionId: string, listener: Listener): () => void {
  let set = listeners.get(sessionId)
  if (!set) {
    set = new Set()
    listeners.set(sessionId, set)
  }
  set.add(listener)
  const rec = recordings.get(sessionId)
  listener(!!rec, rec ? rec.entries.length : 0)
  return () => {
    set!.delete(listener)
    if (set!.size === 0) listeners.delete(sessionId)
  }
}

export function recordOutput(sessionId: string, chunk: string): void {
  const rec = recordings.get(sessionId)
  if (!rec || !chunk) return
  const combined = rec.outputTail + chunk
  rec.outputTail = combined.length > TAIL ? combined.slice(-TAIL) : combined
}

function beginLine(rec: Recording): void {
  if (rec.prompt !== null) return
  rec.prompt = lastScreenLine(rec.outputTail)
  rec.secret = isSecretPrompt(rec.prompt)
}

export function recordKeystrokes(sessionId: string, data: string): void {
  const rec = recordings.get(sessionId)
  if (!rec || !data) return

  for (let i = 0; i < data.length; i += 1) {
    const char = data[i]

    if (char === ESC) {
      beginLine(rec)
      const introducer = data[i + 1]
      const final = data[i + 2]
      if ((introducer === '[' || introducer === 'O') && final && 'ABCD'.includes(final)) rec.edited = true
      let cursor = i + 1
      if (data[cursor] === '[' || data[cursor] === 'O') cursor += 1
      while (cursor < data.length && !/[@-~]/.test(data[cursor])) cursor += 1
      i = cursor
      continue
    }

    if (char === '\r' || char === '\n') {
      // `\r\n` from a paste is one Enter, not two.
      if (char === '\n' && data[i - 1] === '\r') continue
      beginLine(rec)
      rec.entries.push({
        prompt: rec.prompt ?? '',
        line: rec.secret ? '' : rec.line,
        secret: rec.secret,
        edited: rec.edited,
      })
      rec.line = ''
      rec.prompt = null
      rec.secret = false
      rec.edited = false
      // The echoed line and whatever the command prints come next; the prompt
      // for the next line is whatever is last on screen when typing resumes.
      continue
    }

    beginLine(rec)
    if (rec.secret) continue // never buffered

    if (char === '\x7f' || char === '\b') {
      rec.line = rec.line.slice(0, -1)
      continue
    }
    if (char === '\x03' || char === '\x15' || char === '\x07') {
      rec.line = ''
      rec.prompt = null
      rec.edited = false
      continue
    }
    if (char === '\x17') {
      rec.line = rec.line.replace(/\s*\S*$/, '')
      continue
    }
    if (char === '\t') {
      rec.edited = true
      continue
    }
    if (char < ' ') {
      if (char === '\x01' || char === '\x05' || char === '\x12' || char === '\x0b') rec.edited = true
      continue
    }
    if (rec.line.length < MAX_LINE) rec.line += char
  }
  publish(sessionId)
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

/**
 * The part of a prompt worth waiting for.
 *
 * Shell and network-gear prompts (`user@host:~/x$`, `router1(config)#`,
 * `C:\>`) change with the directory, mode or host, so only the terminator is
 * kept. Question prompts (`Username:`, `Password:`, `Continue?`) are kept as
 * their last word, which is what makes them distinct.
 */
export function promptToPattern(prompt: string): string {
  const trimmed = prompt.trim()
  if (!trimmed) return ''
  const terminator = trimmed[trimmed.length - 1]
  if ('#$>%'.includes(terminator)) return `${escapeRegex(terminator)}\\s*$`
  if (terminator === ':' || terminator === '?') {
    const word = trimmed.split(/\s+/).pop() ?? terminator
    if (/^[A-Za-z][A-Za-z0-9 _'-]{0,30}[:?]$/.test(word)) return `${escapeRegex(word)}\\s*$`
    return `${escapeRegex(terminator)}\\s*$`
  }
  // Anything else: the last few characters, as typed on screen.
  return `${escapeRegex(trimmed.slice(-12))}\\s*$`
}

/**
 * Turns a recording into button steps: for each line, wait for its prompt, then
 * send it. The first prompt is skipped when nothing was on screen yet.
 */
export function buildRecordedSteps(entries: RecordedEntry[]): MacroStep[] {
  const steps: MacroStep[] = []
  for (const entry of entries) {
    const pattern = promptToPattern(entry.prompt)
    if (pattern) {
      steps.push(
        MacroStepSchema.parse({ type: 'expect', pattern, timeoutMs: RECORDED_EXPECT_TIMEOUT_MS })
      )
    }
    steps.push(
      MacroStepSchema.parse({
        type: 'send',
        text: entry.secret ? UNPICKED_SECRET : entry.line,
        appendEnter: true,
      })
    )
  }
  return steps
}

/** True while any step still holds a password the operator has not chosen. */
export function hasUnpickedSecret(steps: MacroStep[]): boolean {
  return steps.some(
    (step) =>
      (step.text ?? '').includes(UNPICKED_SECRET) ||
      hasUnpickedSecret(step.thenSteps ?? []) ||
      hasUnpickedSecret(step.elseSteps ?? [])
  )
}

/** A name for the draft: the first command typed, shortened. */
export function suggestButtonName(entries: RecordedEntry[]): string {
  const first = entries.find((e) => !e.secret && e.line.trim())
  return first ? `Recorded: ${first.line.trim().slice(0, 40)}` : 'Recorded button'
}
