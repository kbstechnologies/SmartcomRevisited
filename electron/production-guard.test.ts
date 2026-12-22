import { describe, expect, it, vi } from 'vitest'
import { ProductionGuard } from './production-guard'

const make = (answer: boolean) => {
  const confirm = vi.fn(async (_question: { message: string }) => answer)
  const guard = new ProductionGuard(
    (id) => (id.startsWith('p') ? { sessionId: id, name: id } : null),
    confirm
  )
  return { guard, confirm }
}
const turn = () => new Promise((resolve) => setImmediate(resolve))

describe('ProductionGuard', () => {
  it('asks for every button on production and never elsewhere', async () => {
    const { guard, confirm } = make(true)
    await guard.before('dev', 'x')
    expect(confirm).not.toHaveBeenCalled()
    await guard.before('p1', 'x')
    await guard.before('p1', 'x')
    expect(confirm).toHaveBeenCalledTimes(2)
    await guard.before('p1', 'x', true)
    expect(confirm).toHaveBeenCalledTimes(2)
    await guard.before('p2', 'x', true)
    expect(confirm).toHaveBeenCalledTimes(3)
  })

  it('stops the run on no', async () => {
    await expect(make(false).guard.before('p1', 'x')).rejects.toThrow(/production/)
  })

  it('holds broadcast back from production until answered, once per use', async () => {
    const { guard, confirm } = make(true)
    expect(guard.forBroadcast(['dev', 'p1'])).toEqual(['dev'])
    expect(guard.forBroadcast(['dev', 'p1'])).toEqual(['dev'])
    await turn()
    expect(guard.forBroadcast(['dev', 'p1'])).toEqual(['dev', 'p1'])
    expect(confirm).toHaveBeenCalledTimes(1)
    guard.broadcastChanged()
    expect(guard.forBroadcast(['p1'])).toEqual([])
    const no = make(false).guard
    no.forBroadcast(['p1'])
    await turn()
    expect(no.forBroadcast(['p1', 'dev'])).toEqual(['dev'])
  })
})
