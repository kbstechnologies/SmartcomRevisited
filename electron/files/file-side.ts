import { promises as fs } from 'fs'
import { join as joinLocal } from 'path'
import type { SFTPWrapper, Stats } from 'ssh2'
import type { FileEntry, FileKind } from '../../src/shared/files'

export interface OpenFile {
  /** Bytes read; 0 at the end of the file. */
  read(buffer: Buffer, position: number): Promise<number>
  write(buffer: Buffer, position: number): Promise<void>
  close(): Promise<void>
}

/** A place files live: this computer, or a server over SFTP. */
export interface FileSide {
  /** Whether permission bits mean anything here. */
  readonly posix: boolean
  join(directory: string, relative: string): string
  list(directory: string): Promise<FileEntry[]>
  /** The thing itself; a link is reported as a link. Null when absent. */
  lstat(path: string): Promise<FileEntry | null>
  /** What a link points to. Null when absent or dangling. */
  stat(path: string): Promise<FileEntry | null>
  open(path: string, how: 'read' | 'write' | 'create'): Promise<OpenFile>
  mkdir(path: string): Promise<void>
  unlink(path: string): Promise<void>
  rmdir(path: string): Promise<void>
  /** Fails when `to` exists. */
  rename(from: string, to: string): Promise<void>
  chmod(path: string, mode: number): Promise<void>
  setModified(path: string, mtimeMs: number): Promise<void>
}

export const baseName = (path: string): string =>
  path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''

const kindOf = (stats: {
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
}): FileKind =>
  stats.isSymbolicLink()
    ? 'link'
    : stats.isDirectory()
      ? 'directory'
      : stats.isFile()
        ? 'file'
        : 'other'

const missing = (error: unknown): boolean => {
  const code = (error as { code?: unknown })?.code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 2
}

export class LocalSide implements FileSide {
  readonly posix = process.platform !== 'win32'

  join(directory: string, relative: string) {
    return relative ? joinLocal(directory, ...relative.split('/')) : directory
  }

  private entry(name: string, stats: Awaited<ReturnType<typeof fs.lstat>>): FileEntry {
    return {
      name,
      kind: kindOf(stats),
      size: Number(stats.size),
      mtimeMs: Number(stats.mtimeMs),
      mode: Number(stats.mode) & 0o7777,
    }
  }

  async list(directory: string) {
    const names = await fs.readdir(directory)
    const entries = await Promise.all(names.map((name) => this.lstat(joinLocal(directory, name))))
    // One deleted between the listing and the look is simply not there.
    return entries.filter((entry): entry is FileEntry => entry !== null)
  }

  async lstat(path: string) {
    try {
      return this.entry(baseName(path), await fs.lstat(path))
    } catch (error) {
      if (missing(error)) return null
      throw error
    }
  }

  async stat(path: string) {
    try {
      return this.entry(baseName(path), await fs.stat(path))
    } catch (error) {
      if (missing(error)) return null
      throw error
    }
  }

  async open(path: string, how: 'read' | 'write' | 'create'): Promise<OpenFile> {
    const handle = await fs.open(path, how === 'read' ? 'r' : how === 'create' ? 'wx' : 'w')
    return {
      read: async (buffer, position) =>
        (await handle.read(buffer, 0, buffer.length, position)).bytesRead,
      write: async (buffer, position) => {
        await handle.write(buffer, 0, buffer.length, position)
      },
      close: () => handle.close(),
    }
  }

  async mkdir(path: string) {
    await fs.mkdir(path)
  }
  unlink = (path: string) => fs.unlink(path)
  rmdir = (path: string) => fs.rmdir(path)

  async rename(from: string, to: string) {
    // Node replaces the target without a word. A change of case only is the
    // same file on Windows, and is allowed.
    if (from.toLowerCase() !== to.toLowerCase() && (await this.lstat(to))) {
      throw new Error(`${to} already exists`)
    }
    await fs.rename(from, to)
  }

  chmod = (path: string, mode: number) => fs.chmod(path, mode)

  async setModified(path: string, mtimeMs: number) {
    await fs.utimes(path, new Date(), new Date(mtimeMs))
  }
}

export class SftpSide implements FileSide {
  readonly posix = true

  constructor(
    private readonly sftp: SFTPWrapper,
    private readonly label: string
  ) {}

  /** SFTP says only "Failure" or "Permission denied"; name what it was about. */
  private explain(error: Error, what: string): Error {
    const code = (error as { code?: number }).code
    const reason = code === 3 ? 'permission denied' : error.message
    return Object.assign(new Error(`${what} on ${this.label}: ${reason}`), { code })
  }

  private run<T>(
    what: string,
    start: (done: (error: Error | null | undefined, value?: T) => void) => unknown
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      start((error, value) => (error ? reject(this.explain(error, what)) : resolve(value as T)))
    })
  }

  private entry(name: string, stats: Stats): FileEntry {
    return {
      name,
      kind: kindOf(stats),
      size: stats.size,
      mtimeMs: stats.mtime * 1000,
      mode: stats.mode & 0o7777,
      uid: stats.uid,
      gid: stats.gid,
    }
  }

  join(directory: string, relative: string) {
    if (!relative) return directory
    return directory.endsWith('/') ? directory + relative : `${directory}/${relative}`
  }

  async list(directory: string) {
    const raw = await this.run<Array<{ filename: string; attrs: Stats }>>(
      `Cannot open ${directory}`,
      (done) => this.sftp.readdir(directory, done as never)
    )
    return raw
      .filter((item) => item.filename !== '.' && item.filename !== '..')
      .map((item) => this.entry(item.filename, item.attrs))
  }

  private async look(path: string, how: 'stat' | 'lstat') {
    try {
      return this.entry(
        baseName(path),
        await this.run<Stats>(`Cannot read ${path}`, (done) => this.sftp[how](path, done))
      )
    } catch (error) {
      if (missing(error)) return null
      throw error
    }
  }
  lstat = (path: string) => this.look(path, 'lstat')
  stat = (path: string) => this.look(path, 'stat')

  realpath = (path: string) =>
    this.run<string>(`Cannot resolve ${path}`, (done) => this.sftp.realpath(path, done))

  async open(path: string, how: 'read' | 'write' | 'create'): Promise<OpenFile> {
    const flags = how === 'read' ? 'r' : how === 'create' ? 'wx' : 'w'
    const handle = await this.run<Buffer>(
      `Cannot ${how === 'read' ? 'read' : 'write'} ${path}`,
      (done) => this.sftp.open(path, flags, done)
    )
    return {
      read: (buffer, position) =>
        new Promise((resolve, reject) => {
          this.sftp.read(handle, buffer, 0, buffer.length, position, (error, bytes) => {
            if (!error) resolve(bytes)
            // End of file, which some servers report as an error.
            else if ((error as { code?: number }).code === 1) resolve(0)
            else reject(this.explain(error, `Cannot read ${path}`))
          })
        }),
      write: (buffer, position) =>
        this.run(`Cannot write ${path}`, (done) =>
          this.sftp.write(handle, buffer, 0, buffer.length, position, done)
        ),
      close: () => this.run(`Cannot close ${path}`, (done) => this.sftp.close(handle, done)),
    }
  }

  mkdir = (path: string) =>
    this.run<void>(`Cannot create ${path}`, (done) => this.sftp.mkdir(path, done))
  unlink = (path: string) =>
    this.run<void>(`Cannot delete ${path}`, (done) => this.sftp.unlink(path, done))
  rmdir = (path: string) =>
    this.run<void>(`Cannot delete ${path}`, (done) => this.sftp.rmdir(path, done))

  async rename(from: string, to: string) {
    if (await this.lstat(to)) throw new Error(`${to} already exists on ${this.label}`)
    await this.run<void>(`Cannot move ${from}`, (done) => this.sftp.rename(from, to, done))
  }

  chmod = (path: string, mode: number) =>
    this.run<void>(`Cannot change permissions of ${path}`, (done) =>
      this.sftp.chmod(path, mode, done)
    )

  setModified = (path: string, mtimeMs: number) =>
    this.run<void>(`Cannot set the time of ${path}`, (done) =>
      this.sftp.utimes(path, Math.floor(Date.now() / 1000), Math.floor(mtimeMs / 1000), done)
    )
}
