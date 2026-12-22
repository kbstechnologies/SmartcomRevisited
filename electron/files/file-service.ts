import { randomUUID } from 'crypto'
import { mkdirSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from 'fs'
import { join } from 'path'
import type { Client, SFTPWrapper } from 'ssh2'
import type { FileJob, FolderSync, Place, SideRef, SyncPlan, TextFile } from '../../src/shared/files'
import { execOn, shellQuote } from '../remote-exec'
import { FileJobs } from './file-jobs'
import {
  assertDeletable,
  changeMode,
  ChangedOnServerError,
  compareTrees,
  matcher,
  planCopy,
  planSync,
  readText,
  remove,
  runCopy,
  runSync,
  walk,
  writeText,
} from './file-ops'
import { baseName, LocalSide, SftpSide, type FileSide } from './file-side'

export interface FileServiceOptions {
  /** Lends the connection behind a session or saved profile. */
  withClient: <T>(
    ref: Exclude<SideRef, { kind: 'local' }>,
    options: { interactive: boolean },
    work: (client: Client) => Promise<T>
  ) => Promise<T>
  /** Name for messages, and whether the server is production. */
  describe: (ref: SideRef) => { label: string; production: boolean; profileId?: string }
  /** Asks before something that cannot be undone. */
  confirm: (question: { message: string; detail: string; action: string }) => Promise<boolean>
  audit: (entry: { ref: SideRef; action: string; commands: string[]; error?: string }) => void
  announce: (jobs: FileJob[]) => void
  onEditStatus: (status: EditStatus) => void
  openExternally: (path: string) => Promise<void>
  tempDir: string
}

export interface EditStatus {
  path: string
  label: string
  state: 'watching' | 'saved' | 'conflict' | 'failed'
  message?: string
}

export interface SearchResult {
  paths: string[]
  /** There were more, or time ran out. */
  incomplete: boolean
}

const MAX_RESULTS = 500
const SEARCH_MS = 30_000

/** File management on this computer and on servers, each through its own connection. */
export class FileService {
  readonly jobs: FileJobs
  private readonly plans = new Map<string, { sync: FolderSync; plan: SyncPlan }>()
  private readonly edits = new Map<string, { watcher: FSWatcher; directory: string }>()

  constructor(private readonly options: FileServiceOptions) {
    this.jobs = new FileJobs(options.announce)
  }

  private async withSide<T>(
    ref: SideRef,
    work: (side: FileSide, client?: Client) => Promise<T>,
    interactive = true
  ): Promise<T> {
    if (ref.kind === 'local') return work(new LocalSide())
    const { label } = this.options.describe(ref)
    return this.options.withClient(ref, { interactive }, async (client) => {
      const sftp = await new Promise<SFTPWrapper>((resolve, reject) =>
        client.sftp((error, value) =>
          error
            ? reject(new Error(`${label} offers no file access over SSH: ${error.message}`))
            : resolve(value)
        )
      )
      // Without a listener, a channel error would take the whole app down.
      sftp.on('error', () => undefined)
      try {
        return await work(new SftpSide(sftp, label), client)
      } finally {
        sftp.end()
      }
    })
  }

  private withSides<T>(
    a: SideRef,
    b: SideRef,
    work: (a: FileSide, b: FileSide) => Promise<T>,
    interactive = true
  ): Promise<T> {
    return this.withSide(a, (x) => this.withSide(b, (y) => work(x, y), interactive), interactive)
  }

  /** Runs a change and records it, whichever way it goes. */
  private async audited<T>(
    ref: SideRef,
    action: string,
    commands: string[],
    work: () => Promise<T>
  ): Promise<T> {
    try {
      const result = await work()
      this.options.audit({ ref, action, commands })
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.options.audit({ ref, action, commands, error: message })
      throw error
    }
  }

  private async ask(ref: SideRef, message: string, detail: string, action: string) {
    const { production, label } = this.options.describe(ref)
    const agreed = await this.options.confirm({
      message,
      detail: `${production ? `${label} is a PRODUCTION server.\n\n` : ''}${detail}`,
      action,
    })
    if (!agreed) throw new Error('Cancelled')
  }

  // ------------------------------------------------------------ one place

  list = ({ side, path }: Place) =>
    this.withSide(side, async (files) => {
      const resolved = files instanceof SftpSide ? await files.realpath(path) : path
      return { path: resolved, entries: await files.list(resolved) }
    })

  info = ({ side, path }: Place) => this.withSide(side, (files) => files.stat(path))

  makeFolder = ({ side, path }: Place) =>
    this.audited(side, 'Create folder', [`mkdir ${path}`], () =>
      this.withSide(side, (files) => files.mkdir(path))
    )

  makeFile = ({ side, path }: Place) =>
    this.audited(side, 'Create file', [`create ${path}`], () =>
      this.withSide(side, async (files) => (await files.open(path, 'create')).close())
    )

  move = (side: SideRef, from: string, to: string) =>
    this.audited(side, 'Move', [`mv ${from} ${to}`], () =>
      this.withSide(side, async (files) => {
        assertDeletable(from)
        // Moving onto a folder means into it, as `mv` does.
        const target = await files.stat(to)
        const destination = target?.kind === 'directory' ? files.join(to, baseName(from)) : to
        await files.rename(from, destination)
        return destination
      })
    )

  chmod = (side: SideRef, paths: string[], mode: number, recursive: boolean) =>
    this.audited(
      side,
      'Change permissions',
      paths.map((path) => `chmod ${recursive ? '-R ' : ''}${mode.toString(8)} ${path}`),
      async () => {
        paths.forEach(assertDeletable)
        if (recursive) {
          await this.ask(
            side,
            `Change permissions of ${paths.length === 1 ? paths[0] : `${paths.length} items`} and everything inside?`,
            `New permissions: ${mode.toString(8)}`,
            'Change permissions'
          )
        }
        return this.withSide(side, async (files) => {
          let changed = 0
          for (const path of paths) changed += await changeMode(files, path, mode, recursive)
          return changed
        })
      }
    )

  async remove(side: SideRef, paths: string[]): Promise<string> {
    paths.forEach(assertDeletable)
    const { label } = this.options.describe(side)
    // Counted first, so the question says what is really about to go.
    const items = await this.withSide(side, async (files) => {
      let count = 0
      for (const path of paths) {
        const entry = await files.lstat(path)
        count += entry?.kind === 'directory' ? 1 + (await walk(files, path)).size : entry ? 1 : 0
      }
      return count
    })
    await this.ask(
      side,
      `Delete ${items} item${items === 1 ? '' : 's'} from ${label}?`,
      `${paths.slice(0, 8).join('\n')}${paths.length > 8 ? `\nand ${paths.length - 8} more` : ''}\n\nThis cannot be undone.`,
      'Delete'
    )
    return this.jobs.start(`Delete from ${label}`, (job) =>
      this.audited(side, 'Delete', paths.map((path) => `rm -r ${path}`), () =>
        this.withSide(side, async (files) => {
          job.total(paths.length, 0)
          for (const path of paths) {
            await remove(files, path, job)
            job.fileDone()
          }
        })
      )
    ).id
  }

  /** Finds files by name, or by what is in them. */
  search(
    place: Place,
    query: { name: string; content?: string },
    signal?: AbortSignal
  ): Promise<SearchResult> {
    return this.withSide(place.side, async (files, client) => {
      const pattern = /[*?]/.test(query.name) ? query.name : `*${query.name}*`

      if (client) {
        // The server's own tools are far quicker than reading every folder.
        const where = shellQuote(place.path)
        const command = query.content
          ? `grep -rIlF --include=${shellQuote(pattern)} -e ${shellQuote(query.content)} -- ${where}`
          : `find ${where} -iname ${shellQuote(pattern)} -print`
        const result = await execOn(client, `${command} 2>/dev/null | head -n ${MAX_RESULTS + 1}`, {
          timeoutMs: SEARCH_MS,
          signal,
        })
        const usable = result.stdout.length > 0 || result.code === 0
        if (usable) {
          const paths = result.stdout.split('\n').filter(Boolean)
          return {
            paths: paths.slice(0, MAX_RESULTS),
            incomplete: paths.length > MAX_RESULTS || result.timedOut || result.truncated,
          }
        }
        if (query.content) throw new Error('This server has no grep, so contents cannot be searched')
      }

      const test = matcher([pattern.toLowerCase()])
      const paths: string[] = []
      for (const [relative, entry] of await walk(files, place.path, { signal })) {
        if (!test(entry.name.toLowerCase())) continue
        const full = files.join(place.path, relative)
        if (query.content) {
          if (entry.kind !== 'file') continue
          const text = await readText(files, full).catch(() => null)
          if (!text?.text.includes(query.content)) continue
        }
        if (paths.length === MAX_RESULTS) return { paths, incomplete: true }
        paths.push(full)
      }
      return { paths, incomplete: false }
    })
  }

  // ------------------------------------------------------------ two places

  /**
   * Copies between any two places. Without a decision about files already
   * there it copies nothing and returns them, so the person can choose.
   */
  async copy(
    from: { side: SideRef; paths: string[] },
    to: Place,
    onConflict?: 'overwrite' | 'skip',
    rename?: string
  ): Promise<{ jobId?: string; conflicts: string[]; skipped: string[] }> {
    const sameSide = JSON.stringify(from.side) === JSON.stringify(to.side)
    const plan = await this.withSides(from.side, to.side, (a, b) =>
      planCopy(a, from.paths, b, to.path, { sameSide, rename })
    )
    if (plan.conflicts.length > 0 && !onConflict) {
      return { conflicts: plan.conflicts, skipped: plan.skipped }
    }
    const [source, target] = [from.side, to.side].map((ref) => this.options.describe(ref).label)
    const { id } = this.jobs.start(`Copy from ${source} to ${target}`, (job) =>
      this.audited(
        to.side,
        'Copy',
        from.paths.map((path) => `copy ${source}:${path} ${to.path}`),
        () =>
          this.withSides(from.side, to.side, async (a, b) => {
            job.total(plan.files.length, plan.bytes)
            const result = await runCopy(a, b, plan, onConflict ?? 'skip', {
              ...job,
              onFile: (path) => {
                job.onFile?.(path)
                job.fileDone()
              },
            })
            job.problems(result.errors)
          })
      )
    )
    return { jobId: id, conflicts: [], skipped: plan.skipped }
  }

  compareFolders = (left: Place, right: Place, options: FolderSync['options']) =>
    this.withSides(left.side, right.side, (a, b) =>
      compareTrees({ side: a, path: left.path }, { side: b, path: right.path }, options)
    )

  compareFiles = (left: Place, right: Place): Promise<{ left: TextFile; right: TextFile }> =>
    this.withSides(left.side, right.side, async (a, b) => ({
      left: await readText(a, left.path),
      right: await readText(b, right.path),
    }))

  /** Works out a sync without doing it. This is also the dry run. */
  async planSync(sync: FolderSync, interactive = true): Promise<SyncPlan> {
    const { left, right, options } = sync
    const differences = await this.withSides(
      left.side,
      right.side,
      (a, b) =>
        compareTrees({ side: a, path: left.path }, { side: b, path: right.path }, options),
      interactive
    )
    const plan = { id: randomUUID(), ...planSync(differences, options) }
    this.plans.set(plan.id, { sync, plan })
    // Only what is on screen matters; older plans describe the past.
    for (const id of [...this.plans.keys()].slice(0, -5)) this.plans.delete(id)
    return plan
  }

  /** Carries out a plan exactly as it was shown. */
  async runSync(
    planId: string,
    options: { interactive: boolean } = { interactive: true }
  ): Promise<{ id: string; finished: Promise<FileJob> }> {
    const stored = this.plans.get(planId)
    if (!stored) throw new Error('That comparison is out of date. Compare again.')
    const { sync, plan } = stored
    const deletions = plan.actions.filter((action) => action.kind === 'delete')
    const changed = [...new Set(plan.actions.map((action) => action.on))].map((on) => sync[on].side)

    if (options.interactive) {
      const risky =
        changed.find((ref) => this.options.describe(ref).production) ??
        (deletions.length > 0 ? sync[deletions[0].on].side : undefined)
      if (risky) {
        await this.ask(
          risky,
          `Run "${sync.name}"?`,
          `${plan.actions.length - deletions.length} to copy or create, ${deletions.length} to delete.`,
          deletions.length > 0 ? 'Sync and delete' : 'Sync'
        )
      }
    }
    this.plans.delete(planId)

    return this.jobs.start(`Sync ${sync.name}`, async (job) => {
      const lines = plan.actions.slice(0, 200).map((action) => {
        const place = this.options.describe(sync[action.on].side).label
        return `${action.kind} ${place}:${sync[action.on].path}/${action.path}`
      })
      if (plan.actions.length > 200) lines.push(`and ${plan.actions.length - 200} more`)
      job.total(plan.actions.length, plan.bytes)
      await this.audited(changed[0] ?? sync.right.side, `Sync ${sync.name}`, lines, () =>
        this.withSides(
          sync.left.side,
          sync.right.side,
          async (a, b) => {
            const errors = await runSync(
              { side: a, path: sync.left.path },
              { side: b, path: sync.right.path },
              plan.actions,
              { ...job, onDone: job.fileDone }
            )
            job.problems(errors)
          },
          options.interactive
        )
      )
    })
  }

  // --------------------------------------------------------------- editing

  read = ({ side, path }: Place) => this.withSide(side, (files) => readText(files, path))

  write = (
    { side, path }: Place,
    text: string,
    basedOn?: { mtimeMs: number; size: number }
  ): Promise<{ file?: TextFile; conflict?: string }> =>
    this.audited(side, 'Edit file', [`save ${path}`], () =>
      this.withSide(side, async (files) => {
        try {
          return { file: await writeText(files, path, text, basedOn) }
        } catch (error) {
          if (error instanceof ChangedOnServerError) return { conflict: error.message }
          throw error
        }
      })
    )

  /**
   * Opens a server's file in VS Code, and puts each save back. The copy lives
   * in a private folder and goes when the app closes.
   */
  async editExternally(place: Place): Promise<void> {
    const opened = await this.read(place)
    const { label } = this.options.describe(place.side)
    const directory = join(this.options.tempDir, randomUUID())
    const file = join(directory, baseName(place.path).replace(/[<>:"|?*\\/]/g, '_'))
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(file, opened.text, { mode: 0o600 })

    let version: TextFile = opened
    let last = opened.text
    let saving = Promise.resolve()
    let timer: NodeJS.Timeout | undefined
    const report = (state: EditStatus['state'], message?: string) =>
      this.options.onEditStatus({ path: place.path, label, state, message })

    const save = async () => {
      let text: string
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        return // Mid-save: editors replace the file, and another event follows.
      }
      if (text === last) return
      try {
        const result = await this.write(place, text, version)
        if (result.conflict) {
          report('conflict', `${result.conflict}. Your version is in ${file}`)
          return
        }
        version = result.file!
        last = text
        report('saved')
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        report('failed', `${reason}. Your version is in ${file}`)
      }
    }
    // The folder, not the file: a save that replaces the file ends a file watch.
    const watcher = watch(directory, () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        saving = saving.then(save)
      }, 300)
    })
    this.edits.set(directory, { watcher, directory })
    await this.options.openExternally(file)
    report('watching')
  }

  shutdown() {
    this.jobs.cancelAll()
    for (const { watcher, directory } of this.edits.values()) {
      watcher.close()
      rmSync(directory, { recursive: true, force: true })
    }
    this.edits.clear()
  }
}
