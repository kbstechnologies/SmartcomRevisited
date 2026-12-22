import { EventEmitter } from 'events'
import type { Client } from 'ssh2'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ProfileSchema, type Profile } from '../src/shared/types'
import { ConnectionPool, type PoolDeps } from './connection-pool'

const profile = (extra = {}): Profile =>
  ProfileSchema.parse({ id: 'a', name: 'Web', host: 'h', username: 'u', ...extra })
const no = { interactive: false }

let current: Profile
let open: ReturnType<typeof vi.fn<Parameters<PoolDeps['open']>, ReturnType<PoolDeps['open']>>>
let closed: number
let live: Client | undefined
const make = (idleMs = 1000) =>
  new ConnectionPool({
    getProfile: () => current,
    open,
    live: () => live,
    isFinal: (error) => (error as Error).name === 'Final',
    idleMs,
  })

beforeEach(() => {
  current = profile()
  live = undefined
  closed = 0
  open = vi.fn<Parameters<PoolDeps['open']>, ReturnType<PoolDeps['open']>>(async () => ({
    client: new EventEmitter() as unknown as Client,
    close: () => void closed++,
  }))
})

describe('ConnectionPool', () => {
  it('shares one connection, and closes it once idle', async () => {
    const pool = make(30)
    await Promise.all([1, 2, 3].map(() => pool.use('a', no, async () => undefined)))
    expect(open).toHaveBeenCalledTimes(1)
    expect(closed).toBe(0)
    await vi.waitFor(() => expect(closed).toBe(1))
  })

  it('does not close under somebody still using it', async () => {
    const pool = make(10)
    await pool.use('a', no, () => new Promise((resolve) => setTimeout(resolve, 60)))
    expect(closed).toBe(0)
  })

  it('borrows an open terminal instead of signing in', async () => {
    live = new EventEmitter() as unknown as Client
    await make().use('a', no, async (client) => expect(client).toBe(live))
    expect(open).not.toHaveBeenCalled()
  })

  it('reconnects after a drop and after the connection is edited', async () => {
    const pool = make()
    await pool.use('a', no, async (client) => void client.emit('close'))
    await pool.use('a', no, async () => undefined)
    expect(open).toHaveBeenCalledTimes(2)
    current = profile({ host: 'other' })
    await pool.use('a', no, async () => undefined)
    expect(open).toHaveBeenCalledTimes(3)
  })

  it('never repeats a rejected sign-in unattended', async () => {
    const pool = make()
    open.mockRejectedValue(Object.assign(new Error('Rejected.'), { name: 'Final' }))
    await expect(pool.use('a', no, async () => 1)).rejects.toThrow('Rejected.')
    await expect(pool.use('a', no, async () => 1)).rejects.toThrow(/Connect to "Web" yourself/)
    expect(open).toHaveBeenCalledTimes(1)
    pool.unblock('a')
    await expect(pool.use('a', no, async () => 1)).rejects.toThrow()
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('does retry a server that was only unreachable', async () => {
    const pool = make()
    open.mockRejectedValueOnce(new Error('ECONNREFUSED'))
    await expect(pool.use('a', no, async () => 1)).rejects.toThrow()
    expect(await pool.use('a', no, async () => 1)).toBe(1)
  })
})
