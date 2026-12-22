import type { IpcChannel } from '@shared/ipc'

/** Calls the main process, throwing its error message when it refuses. */
export async function call<T>(channel: IpcChannel, data?: unknown): Promise<T> {
  const response = await window.electronAPI.invoke<T>(channel, data)
  if (!response.success) throw new Error(response.error || `${channel} failed`)
  return response.data as T
}

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
