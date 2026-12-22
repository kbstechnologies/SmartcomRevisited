import { beforeEach, expect, it, vi } from 'vitest'
import { AppLock, type AppLockDeps } from './app-lock'

let vault: Map<string, string>
let saved: ReturnType<AppLockDeps['settings']['get']>
let clock: number
const onChange = vi.fn()
const make = () =>
  new AppLock({
    secrets: {
      get: async (account) => vault.get(account) ?? null,
      set: async (account, value) => void vault.set(account, value),
      delete: async (account) => void vault.delete(account),
    },
    settings: { get: () => saved, set: (value) => void (saved = value) },
    onChange,
    now: () => clock,
  })

beforeEach(() => {
  vault = new Map()
  saved = null
  clock = 0
  onChange.mockClear()
})

it('locks, and opens only for the passphrase', async () => {
  const lock = make()
  expect(() => lock.lock()).toThrow('Set a passphrase')
  await lock.setPassphrase('', 'correct horse')
  expect([...vault.values()].join()).not.toContain('correct horse')
  lock.lock()
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ locked: true }))
  await expect(lock.unlock('wrong')).rejects.toThrow('not right')
  expect(lock.isLocked).toBe(true)
  await lock.unlock('correct horse')
  expect(lock.isLocked).toBe(false)
})

it('needs the current passphrase to change or remove it', async () => {
  const lock = make()
  await lock.setPassphrase('', 'first one')
  await expect(lock.setPassphrase('nope', '')).rejects.toThrow('not right')
  await lock.setPassphrase('first one', '')
  expect(lock.state().configured).toBe(false)
})

it('slows down guessing, even with the right answer', async () => {
  const lock = make()
  await lock.setPassphrase('', 'correct horse')
  lock.lock()
  for (let n = 0; n < 5; n++) await expect(lock.unlock('bad')).rejects.toThrow('not right')
  await expect(lock.unlock('correct horse')).rejects.toThrow('Wait 5 seconds')
  clock += 5001
  await lock.unlock('correct horse')
  expect(lock.isLocked).toBe(false)
})

it('locks when idle, with the screen, and at the start when asked', async () => {
  const lock = make()
  lock.idle(1e6)
  lock.screenLocked()
  expect(lock.isLocked).toBe(false) // No passphrase: it could never be opened.
  await lock.setPassphrase('', 'correct horse')
  lock.configure({ idleMinutes: 10, onScreenLock: false, atStart: true })
  lock.idle(599)
  lock.screenLocked()
  expect(lock.isLocked).toBe(false)
  lock.idle(600)
  expect(lock.isLocked).toBe(true)

  const next = make()
  await next.load()
  expect(next.isLocked).toBe(true)
})
