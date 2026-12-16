import { lstat, readdir } from 'fs/promises'
import { basename, join } from 'path'

/**
 * Turns what the operator picked or dropped — files, folders, or both — into
 * the uploads it means.
 *
 * A folder goes across whole, under its own name, so dropping `configs` on
 * `/etc/app` gives `/etc/app/configs/...`, as `scp -r` does. Every folder in
 * the tree is listed, empty ones included, so the caller can create them on
 * the host before the first file needs one.
 *
 * Links are skipped rather than followed: a link back up the tree would walk
 * forever, and one pointing elsewhere on the disk would quietly send files the
 * operator never looked at.
 */

export interface UploadPlan {
  /** Remote folders to create, parents before children. */
  directories: string[]
  files: Array<{ localPath: string; remotePath: string; size: number }>
  /** Total bytes, for the confirmation. */
  bytes: number
  /** Links and anything else that is not a plain file or folder. */
  skipped: string[]
}

/** More than this is almost certainly the wrong folder. */
export const MAX_UPLOAD_FILES = 10_000

export const joinRemotePath = (directory: string, name: string): string =>
  directory.endsWith('/') ? `${directory}${name}` : `${directory}/${name}`

export async function planUpload(
  localPaths: string[],
  remoteDirectory: string
): Promise<UploadPlan> {
  const plan: UploadPlan = { directories: [], files: [], bytes: 0, skipped: [] }

  const visit = async (localPath: string, remotePath: string): Promise<void> => {
    const stats = await lstat(localPath)

    if (stats.isFile()) {
      if (plan.files.length >= MAX_UPLOAD_FILES) {
        throw new Error(
          `That is more than ${MAX_UPLOAD_FILES.toLocaleString()} files. Pick a smaller folder.`
        )
      }
      plan.files.push({ localPath, remotePath, size: stats.size })
      plan.bytes += stats.size
      return
    }

    if (stats.isDirectory()) {
      plan.directories.push(remotePath)
      const children = await readdir(localPath)
      children.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      for (const child of children) {
        await visit(join(localPath, child), joinRemotePath(remotePath, child))
      }
      return
    }

    plan.skipped.push(localPath)
  }

  for (const localPath of localPaths) {
    const name = basename(localPath)
    // A drive root such as `C:\` has no name to recreate on the host.
    if (!name)
      throw new Error(`${localPath} cannot be uploaded as a whole. Pick a folder inside it.`)
    await visit(localPath, joinRemotePath(remoteDirectory, name))
  }

  return plan
}
