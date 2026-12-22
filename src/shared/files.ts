import { z } from 'zod'

/** File management: what both processes say to each other about files. */

/** Where a path is. */
export const SideRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local') }),
  z.object({ kind: z.literal('session'), sessionId: z.string() }),
  z.object({ kind: z.literal('profile'), profileId: z.string() }),
])
export type SideRef = z.infer<typeof SideRefSchema>

export const PlaceSchema = z.object({ side: SideRefSchema, path: z.string().min(1) })
export type Place = z.infer<typeof PlaceSchema>

export type FileKind = 'file' | 'directory' | 'link' | 'other'

export interface FileEntry {
  name: string
  kind: FileKind
  size: number
  mtimeMs: number
  /** Permission bits only, such as 0o644. */
  mode: number
  uid?: number
  gid?: number
}

export type DifferenceState = 'left' | 'right' | 'different' | 'same'

export interface TreeDifference {
  /** Relative to both roots, with forward slashes. */
  path: string
  state: DifferenceState
  left?: FileEntry
  right?: FileEntry
}

export const SyncOptionsSchema = z.object({
  /** `both` copies whichever is newer and never deletes. */
  direction: z.enum(['left-to-right', 'right-to-left', 'both']),
  /** Removes what the source does not have. One-way only. */
  deleteExtra: z.boolean().default(false),
  /** `content` reads every file of equal size; slower and certain. */
  compareBy: z.enum(['time', 'content']).default('time'),
  /** Names or paths to leave alone, `*` allowed. */
  exclude: z.array(z.string()).default([]),
})
export type SyncOptions = z.infer<typeof SyncOptionsSchema>

export const FolderSyncSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, 'Give the sync a name'),
  left: PlaceSchema,
  right: PlaceSchema,
  options: SyncOptionsSchema,
})
export type FolderSync = z.infer<typeof FolderSyncSchema>

export interface SyncAction {
  kind: 'copy' | 'mkdir' | 'delete'
  /** The side that changes. */
  on: 'left' | 'right'
  path: string
  size: number
}

export interface SyncPlan {
  id: string
  actions: SyncAction[]
  /** Differences left alone, and why. */
  skipped: Array<{ path: string; reason: string }>
  bytes: number
}

export type FileJobStatus = 'running' | 'done' | 'failed' | 'cancelled'

export interface FileJob {
  id: string
  title: string
  status: FileJobStatus
  current?: string
  filesDone: number
  filesTotal: number
  bytesDone: number
  bytesTotal: number
  bytesPerSecond: number
  errors: string[]
  startedAt: string
  finishedAt?: string
}

export interface TextFile {
  path: string
  text: string
  mtimeMs: number
  size: number
  mode: number
}

/** Larger than this is not something to open in a text box. */
export const MAX_EDIT_BYTES = 2 * 1024 * 1024

export const formatMode = (mode: number): string =>
  [6, 3, 0]
    .map((shift) => {
      const bits = (mode >> shift) & 7
      return `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${bits & 1 ? 'x' : '-'}`
    })
    .join('')
