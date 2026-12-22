import { createHash } from 'crypto'
import type { FileEntry, SyncAction, SyncOptions, TreeDifference } from '../../src/shared/files'
import { MAX_EDIT_BYTES, type TextFile } from '../../src/shared/files'
import { baseName, type FileSide, type OpenFile } from './file-side'

/** A tree larger than this was almost certainly picked by mistake. */
export const MAX_TREE_ENTRIES = 50_000
const MAX_TREE_DEPTH = 64
/** What every SFTP server accepts in one request. */
const CHUNK = 32_000
/** Requests in flight per file, so distance costs little. */
const WINDOW = 16

export interface Progress {
  signal?: AbortSignal
  onFile?: (path: string) => void
  onBytes?: (bytes: number) => void
}

const check = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new Error('Cancelled')
}

/** `*` within a name, `**` across folders. A bare name matches at any depth. */
export function matcher(patterns: string[]): (path: string) => boolean {
  const tests = patterns
    .map((pattern) => pattern.trim().replace(/^\.?\//, '').replace(/\/$/, ''))
    .filter(Boolean)
    .map((pattern) => {
      const body = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '\u0000')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/\u0000/g, '.*')
      return new RegExp(pattern.includes('/') ? `^${body}(/|$)` : `(^|/)${body}(/|$)`)
    })
  return (path) => tests.some((test) => test.test(path))
}

/**
 * Everything under a folder, by relative path, parents before children. Links
 * are listed and never followed: one pointing upwards has no end.
 */
export async function walk(
  side: FileSide,
  root: string,
  options: { exclude?: string[]; signal?: AbortSignal; limit?: number } = {}
): Promise<Map<string, FileEntry>> {
  const excluded = matcher(options.exclude ?? [])
  const limit = options.limit ?? MAX_TREE_ENTRIES
  const found = new Map<string, FileEntry>()

  const visit = async (relative: string, depth: number): Promise<void> => {
    check(options.signal)
    if (depth > MAX_TREE_DEPTH) throw new Error(`${root} has folders nested too deeply`)
    const entries = await side.list(side.join(root, relative))
    entries.sort((a, b) => (a.name < b.name ? -1 : 1))
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name
      if (excluded(path)) continue
      if (found.size >= limit) {
        throw new Error(`${root} holds more than ${limit.toLocaleString()} items. Choose less.`)
      }
      found.set(path, entry)
      if (entry.kind === 'directory') await visit(path, depth + 1)
    }
  }
  await visit('', 0)
  return found
}

/** Fills a block. Shorter than asked for only at the end of the file. */
async function readBlock(file: OpenFile, position: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(CHUNK)
  let filled = 0
  while (filled < CHUNK) {
    const bytes = await file.read(buffer.subarray(filled), position + filled)
    if (bytes === 0) break
    filled += bytes
  }
  return buffer.subarray(0, filled)
}

/** A file from start to end, reading ahead so that distance costs little. */
async function* contents(file: OpenFile, signal?: AbortSignal): AsyncGenerator<Buffer> {
  const ahead: Array<Promise<Buffer>> = []
  let next = 0
  const request = () => {
    const block = readBlock(file, next)
    // Abandoned when the caller stops early; its failure is then nobody's.
    block.catch(() => undefined)
    ahead.push(block)
    next += CHUNK
  }
  try {
    for (let i = 0; i < WINDOW; i++) request()
    for (;;) {
      check(signal)
      const block = await ahead.shift()!
      if (block.length > 0) yield block
      if (block.length < CHUNK) return
      request()
    }
  } finally {
    await Promise.allSettled(ahead)
  }
}

/** Copies one file's contents, keeping its time and, between servers, its permissions. */
export async function copyFile(
  from: FileSide,
  source: string,
  to: FileSide,
  target: string,
  entry: FileEntry,
  progress: Progress = {}
): Promise<void> {
  check(progress.signal)
  const existed = (await to.stat(target)) !== null
  const input = await from.open(source, 'read')
  try {
    const output = await to.open(target, 'write')
    let complete = false
    try {
      let next = 0
      let ended = false
      const worker = async () => {
        while (!ended) {
          check(progress.signal)
          const start = next
          next += CHUNK
          const block = await readBlock(input, start)
          if (block.length < CHUNK) ended = true
          if (block.length > 0) {
            await output.write(block, start)
            progress.onBytes?.(block.length)
          }
        }
      }
      const results = await Promise.allSettled(Array.from({ length: WINDOW }, worker))
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
      if (failed) throw failed.reason
      complete = true
    } finally {
      await output.close().catch((error) => {
        if (complete) throw error
      })
      // Half a file under the right name is worse than none.
      if (!complete && !existed) await to.unlink(target).catch(() => undefined)
    }
  } finally {
    await input.close().catch(() => undefined)
  }

  if (from.posix && to.posix && !existed) await to.chmod(target, entry.mode).catch(() => undefined)
  // Without this every later comparison would call the copy "different".
  await to.setModified(target, entry.mtimeMs).catch(() => undefined)
}

export interface CopyPlan {
  directories: string[]
  files: Array<{ source: string; target: string; entry: FileEntry }>
  /** Files already at the destination. */
  conflicts: string[]
  /** Links and devices, which are not copied. */
  skipped: string[]
  bytes: number
}

/** What copying `sources` into `directory` involves, before anything is written. */
export async function planCopy(
  from: FileSide,
  sources: string[],
  to: FileSide,
  directory: string,
  options: { sameSide: boolean; signal?: AbortSignal; rename?: string }
): Promise<CopyPlan> {
  const plan: CopyPlan = { directories: [], files: [], conflicts: [], skipped: [], bytes: 0 }
  const place = await to.stat(directory)
  if (place?.kind !== 'directory') throw new Error(`${directory} is not a folder`)

  const addFile = async (source: string, target: string, entry: FileEntry) => {
    const existing = await to.stat(target)
    if (existing?.kind === 'directory') {
      throw new Error(`${target} is a folder, so a file cannot replace it`)
    }
    if (existing) plan.conflicts.push(target)
    plan.files.push({ source, target, entry })
    plan.bytes += entry.size
  }

  for (const source of sources) {
    // A link the person picked themselves is followed; ones inside are not.
    const entry = await from.stat(source)
    if (!entry) throw new Error(`${source} no longer exists`)
    const target = to.join(directory, options.rename ?? baseName(source))
    if (options.sameSide) {
      const [a, b] = [source, target].map((path) => path.replace(/[\\/]+$/, ''))
      if (a === b) throw new Error(`${source} is already there`)
      if (b.startsWith(`${a}/`) || b.startsWith(`${a}\\`)) {
        throw new Error(`${source} cannot be copied into itself`)
      }
    }

    if (entry.kind !== 'directory') {
      await addFile(source, target, entry)
      continue
    }
    plan.directories.push(target)
    for (const [relative, child] of await walk(from, source, options)) {
      if (child.kind === 'directory') plan.directories.push(to.join(target, relative))
      else if (child.kind === 'file') {
        await addFile(from.join(source, relative), to.join(target, relative), child)
      } else plan.skipped.push(from.join(source, relative))
    }
  }
  return plan
}

/** Small files are mostly waiting; a few at once hides that. */
const FILES_AT_ONCE = 4

async function inParallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values()
  const worker = async () => {
    for (const item of queue) await work(item)
  }
  const results = await Promise.allSettled(Array.from({ length: FILES_AT_ONCE }, worker))
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed) throw failed.reason
}

/** Carries out a plan. A file that fails is reported and the rest go on. */
export async function runCopy(
  from: FileSide,
  to: FileSide,
  plan: CopyPlan,
  onConflict: 'overwrite' | 'skip',
  progress: Progress = {}
): Promise<{ copied: number; errors: string[] }> {
  const errors: string[] = []
  const conflicts = new Set(plan.conflicts)
  let copied = 0

  for (const directory of plan.directories) {
    check(progress.signal)
    if ((await to.stat(directory))?.kind !== 'directory') await to.mkdir(directory)
  }
  await inParallel(plan.files, async ({ source, target, entry }) => {
    check(progress.signal)
    if (onConflict === 'skip' && conflicts.has(target)) return
    progress.onFile?.(target)
    try {
      await copyFile(from, source, to, target, entry, progress)
      copied++
    } catch (error) {
      check(progress.signal)
      errors.push(error instanceof Error ? error.message : String(error))
    }
  })
  return { copied, errors }
}

/** Refuses paths whose deletion is never what anybody meant. */
export function assertDeletable(path: string): void {
  const clean = path.replace(/[\\/]+/g, '/').replace(/(.)\/$/, '$1')
  if (/(^|\/)\.\.?(\/|$)/.test(clean)) throw new Error(`"${path}" is not a full path`)
  if (clean === '' || clean === '/' || /^[a-z]:\/?$/i.test(clean)) {
    throw new Error('A whole filesystem cannot be deleted from here')
  }
  if (/^\/(bin|boot|dev|etc|home|lib|lib64|opt|proc|root|run|sbin|srv|sys|usr|var)$/.test(clean)) {
    throw new Error(`${path} is a system folder and cannot be deleted from here`)
  }
}

/** Deletes a file, a link (not its target), or a folder with everything in it. */
export async function remove(
  side: FileSide,
  path: string,
  progress: Progress = {}
): Promise<number> {
  assertDeletable(path)
  check(progress.signal)
  const entry = await side.lstat(path)
  if (!entry) return 0
  if (entry.kind !== 'directory') {
    progress.onFile?.(path)
    await side.unlink(path)
    return 1
  }
  const tree = [...(await walk(side, path, { signal: progress.signal }))].reverse()
  let removed = 0
  for (const [relative, child] of tree) {
    check(progress.signal)
    const full = side.join(path, relative)
    progress.onFile?.(full)
    await (child.kind === 'directory' ? side.rmdir(full) : side.unlink(full))
    removed++
  }
  await side.rmdir(path)
  return removed + 1
}

export async function changeMode(
  side: FileSide,
  path: string,
  mode: number,
  recursive: boolean,
  signal?: AbortSignal
): Promise<number> {
  const targets: Array<[string, boolean]> = [[path, (await side.stat(path))?.kind === 'directory']]
  if (recursive && targets[0][1]) {
    for (const [relative, entry] of await walk(side, path, { signal })) {
      // Following a link would change something outside the folder.
      if (entry.kind === 'link') continue
      targets.push([side.join(path, relative), entry.kind === 'directory'])
    }
  }
  // Deepest first: taking away access to a folder must not cut off what is in it.
  for (const [target, isDirectory] of targets.reverse()) {
    check(signal)
    // A folder needs its execute bit wherever it can be read, or it cannot be opened.
    const bits = isDirectory && recursive ? mode | ((mode & 0o444) >> 2) : mode
    await side.chmod(target, bits)
  }
  return targets.length
}

const digest = async (side: FileSide, path: string, signal?: AbortSignal): Promise<string> => {
  const hash = createHash('sha256')
  const file = await side.open(path, 'read')
  try {
    for await (const chunk of contents(file, signal)) hash.update(chunk)
    return hash.digest('hex')
  } finally {
    await file.close().catch(() => undefined)
  }
}

export async function compareTrees(
  left: { side: FileSide; path: string },
  right: { side: FileSide; path: string },
  options: Pick<SyncOptions, 'compareBy' | 'exclude'>,
  signal?: AbortSignal
): Promise<TreeDifference[]> {
  const [a, b] = await Promise.all(
    [left, right].map(({ side, path }) => walk(side, path, { exclude: options.exclude, signal }))
  )
  const result: TreeDifference[] = []

  for (const path of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    check(signal)
    const [l, r] = [a.get(path), b.get(path)]
    let state: TreeDifference['state'] = 'same'
    if (!r) state = 'left'
    else if (!l) state = 'right'
    else if (l.kind !== r.kind) state = 'different'
    else if (l.kind === 'file') {
      if (l.size !== r.size) state = 'different'
      else if (options.compareBy === 'content') {
        const [x, y] = await Promise.all([
          digest(left.side, left.side.join(left.path, path), signal),
          digest(right.side, right.side.join(right.path, path), signal),
        ])
        if (x !== y) state = 'different'
        // SFTP keeps whole seconds and FAT two; closer than that is equal.
      } else if (Math.abs(l.mtimeMs - r.mtimeMs) > 2000) state = 'different'
    }
    result.push({ path, state, left: l, right: r })
  }
  return result
}

/** Turns differences into steps, in an order that can be carried out. */
export function planSync(
  differences: TreeDifference[],
  options: SyncOptions
): { actions: SyncAction[]; skipped: Array<{ path: string; reason: string }>; bytes: number } {
  const actions: SyncAction[] = []
  const deletions: SyncAction[] = []
  const skipped: Array<{ path: string; reason: string }> = []

  for (const { path, state, left, right } of differences) {
    if (state === 'same') continue
    if (left && right && left.kind !== right.kind) {
      skipped.push({ path, reason: `A ${left.kind} on the left and a ${right.kind} on the right` })
      continue
    }

    let to: 'left' | 'right'
    if (options.direction === 'left-to-right') to = 'right'
    else if (options.direction === 'right-to-left') to = 'left'
    else if (state === 'left') to = 'right'
    else if (state === 'right') to = 'left'
    else if (Math.abs(left!.mtimeMs - right!.mtimeMs) <= 2000) {
      skipped.push({ path, reason: 'Changed on both sides at the same time' })
      continue
    } else to = left!.mtimeMs > right!.mtimeMs ? 'right' : 'left'

    const source = to === 'right' ? left : right
    if (!source) {
      const extra = (to === 'right' ? right : left)!
      if (options.deleteExtra && options.direction !== 'both') {
        deletions.push({ kind: 'delete', on: to, path, size: extra.size })
      } else {
        skipped.push({ path, reason: `Only on the ${to}; deleting is off` })
      }
    } else if (source.kind === 'directory') {
      actions.push({ kind: 'mkdir', on: to, path, size: 0 })
    } else if (source.kind === 'file') {
      actions.push({ kind: 'copy', on: to, path, size: source.size })
    } else {
      skipped.push({ path, reason: 'Links are not copied' })
    }
  }

  return {
    // Children sort after their folder, so backwards empties it first.
    actions: [...actions, ...deletions.reverse()],
    skipped,
    bytes: actions.reduce((total, action) => total + action.size, 0),
  }
}

export async function runSync(
  left: { side: FileSide; path: string },
  right: { side: FileSide; path: string },
  actions: SyncAction[],
  progress: Progress & { onDone?: () => void } = {}
): Promise<string[]> {
  const errors: string[] = []
  const perform = async (action: SyncAction) => {
    check(progress.signal)
    const [from, to] = action.on === 'right' ? [left, right] : [right, left]
    const source = from.side.join(from.path, action.path)
    const target = to.side.join(to.path, action.path)
    progress.onFile?.(target)
    try {
      if (action.kind === 'mkdir') {
        await to.side.mkdir(target)
      } else if (action.kind === 'copy') {
        const entry = await from.side.stat(source)
        if (!entry) throw new Error(`${source} disappeared before it was copied`)
        await copyFile(from.side, source, to.side, target, entry, progress)
      } else {
        const entry = await to.side.lstat(target)
        // rmdir refuses a folder that has gained something since the plan.
        if (entry) await (entry.kind === 'directory' ? to.side.rmdir(target) : to.side.unlink(target))
      }
    } catch (error) {
      check(progress.signal)
      errors.push(error instanceof Error ? error.message : String(error))
    }
    progress.onDone?.()
  }

  // Folders before what goes in them, and deletions last and in their order.
  const of = (kind: SyncAction['kind']) => actions.filter((action) => action.kind === kind)
  for (const action of of('mkdir')) await perform(action)
  await inParallel(of('copy'), perform)
  for (const action of of('delete')) await perform(action)
  return errors
}

export async function readText(side: FileSide, path: string): Promise<TextFile> {
  const entry = await side.stat(path)
  if (!entry) throw new Error(`${path} no longer exists`)
  if (entry.kind !== 'file') throw new Error(`${path} is not a file`)
  if (entry.size > MAX_EDIT_BYTES) throw new Error(`${path} is too large to open here`)

  const file = await side.open(path, 'read')
  const parts: Buffer[] = []
  try {
    let size = 0
    for await (const chunk of contents(file)) {
      parts.push(chunk)
      size += chunk.length
      if (size > MAX_EDIT_BYTES) throw new Error(`${path} is too large to open here`)
    }
  } finally {
    await file.close().catch(() => undefined)
  }
  const data = Buffer.concat(parts)
  const text = data.toString('utf8')
  // Saving something that did not survive decoding would corrupt it.
  if (data.includes(0) || !Buffer.from(text, 'utf8').equals(data)) {
    throw new Error(`${path} is not a UTF-8 text file`)
  }
  return { path, text, mtimeMs: entry.mtimeMs, size: entry.size, mode: entry.mode }
}

export class ChangedOnServerError extends Error {}

/** Saves in place, so owner and permissions stay as they are. */
export async function writeText(
  side: FileSide,
  path: string,
  text: string,
  /** The version this edit began from. Absent when overwriting on purpose. */
  basedOn?: { mtimeMs: number; size: number }
): Promise<TextFile> {
  if (basedOn) {
    const now = await side.stat(path)
    if (!now || now.size !== basedOn.size || Math.abs(now.mtimeMs - basedOn.mtimeMs) >= 1000) {
      throw new ChangedOnServerError(
        now ? `${path} was changed by someone else since you opened it` : `${path} was deleted`
      )
    }
  }
  const data = Buffer.from(text, 'utf8')
  const file = await side.open(path, 'write')
  try {
    for (let at = 0; at < data.length; at += CHUNK) {
      await file.write(data.subarray(at, at + CHUNK), at)
    }
  } finally {
    await file.close()
  }
  const saved = await side.stat(path)
  if (!saved || saved.size !== data.length) {
    throw new Error(`${path} was not saved completely. Is the disk full?`)
  }
  return { path, text, mtimeMs: saved.mtimeMs, size: saved.size, mode: saved.mode }
}
