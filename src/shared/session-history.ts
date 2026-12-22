export interface PastSession {
  id: string
  profileId?: string
  name: string
  address: string
  startedAt: string
  endedAt?: string
  error?: string
  logPath?: string
  /** The line that matched, when logs were searched. */
  match?: string
}
