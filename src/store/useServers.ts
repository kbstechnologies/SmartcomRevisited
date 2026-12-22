import { create } from 'zustand'
import { call } from '../lib/api'
import type { Alert, ServerStatus } from '@shared/monitor'

interface ServersStore {
  /** By connection id. */
  servers: Record<string, ServerStatus>
  alerts: Alert[]
  load: () => Promise<void>
}

/** What is known about each server's health. The main process says when to ask again. */
export const useServers = create<ServersStore>((set) => ({
  servers: {},
  alerts: [],
  load: async () => {
    const [servers, alerts] = await Promise.all([
      call<ServerStatus[]>('servers:status'),
      call<Alert[]>('alerts:list'),
    ])
    set({ servers: Object.fromEntries(servers.map((item) => [item.profileId, item])), alerts })
  },
}))

/** Keeps the store current for as long as the window is open. */
export function followServers(): () => void {
  const load = () => void useServers.getState().load().catch(() => undefined)
  load()
  window.electronAPI.on('servers-changed', load)
  // Staleness comes from time passing, which nothing announces.
  const timer = setInterval(load, 60_000)
  return () => {
    window.electronAPI.off('servers-changed', load)
    clearInterval(timer)
  }
}
