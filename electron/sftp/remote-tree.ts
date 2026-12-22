import { mkdir } from 'fs/promises'
import { uniqueLocalPath } from './sftp-service'
import { joinRemotePath } from './local-tree'

/**
 * Turns what the operator selected in the file browser — files, folders, or
 * both — into the downloads it means.
 *
 * The other half of `planUpload`. A folder comes across whole, under its own
 * name, subfolders included, even empty ones, as `scp -r` does: selecting
 * `/etc/app` and saving into `Downloads` gives `Downloads\app\...`. If
 * `Downloads\app` is already there, the folder lands as `app (2)` rather than
 * mixing into, or overwriting, what is already on disk.
 *
 * Links *inside* a folder are skipped rather than followed: a link back up the
 * tree would walk forever, and one pointing elsewhere on the device would
 * quietly fetch a filesystem the operator never looked at. A link the operator
 * selected themselves is followed — that one they did look at.
 *
 * The walk is bounded (`MAX_DOWNLOAD_FILES`, `MAX_DOWNLOAD_FOLDERS`,
 * `MAX_DOWNLOAD_DEPTH`): a whole device filesystem selected by mistake stops
 * with a message instead of a queue nobody asked for.
 */

/** One entry as the host lists it, from `lstat`-style attributes. */
export interface RemoteTreeEntry {
  name: string
  isDirectory: boolean
  isSymlink: boolean
  size: number
}

/** What the operator selected: a path on the host, and whether it is a folder. */
export interface DownloadRoot {
  remotePath: string
  name: string
  /** Absent or false: a single file. */
  isDirectory?: boolean
  size: number
}

export interface DownloadPlan {
  /** Local folders to create, parents before children. */
  directories: string[]
  files: Array<{ remotePath: string; localPath: string; size: number }>
  /** Total bytes, for the confirmation. */
  bytes: number
  /** Remote links and anything else that is not a plain file or folder. */
  skipped: string[]
  /** Remote folders that could not be listed (permissions, mostly), with why. */
  unreadable: Array<{ remotePath: string; error: string }>
}

/** More than this is almost certainly the wrong folder. Same as uploads. */
export const MAX_DOWNLOAD_FILES = 10_000
export const MAX_DOWNLOAD_FOLDERS = 5_000
/** Deeper than any real config tree; a loop that got past the link check stops here. */
export const MAX_DOWNLOAD_DEPTH = 32

export async function planDownload(
  roots: DownloadRoot[],
  localDirectory: string,
  readdir: (remotePath: string) => Promise<RemoteTreeEntry[]>
): Promise<DownloadPlan> {
  const plan: DownloadPlan = { directories: [], files: [], bytes: 0, skipped: [], unreadable: [] }
  /** Local paths this plan has claimed, so two names that clean up alike don't collide. */
  const taken = new Set<string>()

  const addFile = (remotePath: string, localPath: string, size: number) => {
    if (plan.files.length >= MAX_DOWNLOAD_FILES) {
      throw new Error(
        `That is more than ${MAX_DOWNLOAD_FILES.toLocaleString()} files. Pick a smaller folder.`
      )
    }
    plan.files.push({ remotePath, localPath, size })
    plan.bytes += size
  }

  const visit = async (remoteFolder: string, localFolder: string, depth: number) => {
    if (depth > MAX_DOWNLOAD_DEPTH) {
      throw new Error(
        `${remoteFolder} is more than ${MAX_DOWNLOAD_DEPTH} folders deep. Pick a folder further down.`
      )
    }
    if (plan.directories.length >= MAX_DOWNLOAD_FOLDERS) {
      throw new Error(
        `That is more than ${MAX_DOWNLOAD_FOLDERS.toLocaleString()} folders. Pick a smaller folder.`
      )
    }
    plan.directories.push(localFolder)

    let entries: RemoteTreeEntry[]
    try {
      entries = await readdir(remoteFolder)
    } catch (error) {
      plan.unreadable.push({
        remotePath: remoteFolder,
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }

    const sorted = entries
      .filter(entry => entry.name !== '.' && entry.name !== '..')
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))

    for (const entry of sorted) {
      const remotePath = joinRemotePath(remoteFolder, entry.name)

      if (entry.isSymlink) {
        plan.skipped.push(remotePath)
        continue
      }

      const localPath = uniqueLocalPath(localFolder, entry.name, taken)
      taken.add(localPath)

      if (entry.isDirectory) {
        await visit(remotePath, localPath, depth + 1)
      } else {
        addFile(remotePath, localPath, entry.size)
      }
    }
  }

  for (const root of roots) {
    // The host's own name for it, not the last segment of the path typed: a
    // root of `.` or `/` has no name worth recreating.
    const name = root.name || root.remotePath.split('/').filter(Boolean).pop() || ''
    if (!name || name === '.' || name === '..') {
      throw new Error(`${root.remotePath} cannot be downloaded as a whole. Pick a folder inside it.`)
    }

    const localPath = uniqueLocalPath(localDirectory, name, taken)
    taken.add(localPath)

    if (root.isDirectory) {
      await visit(root.remotePath, localPath, 0)
    } else {
      addFile(root.remotePath, localPath, root.size)
    }
  }

  return plan
}

/** Creates the plan's local folders, parents first. Existing ones are left alone. */
export async function makeLocalDirectories(directories: string[]): Promise<void> {
  for (const directory of directories) {
    await mkdir(directory, { recursive: true })
  }
}
