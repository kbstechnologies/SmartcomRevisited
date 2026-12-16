import { describe, expect, it, vi } from 'vitest'
import { focusTerminal, registerTerminalFocus } from './terminalFocus'

describe('terminalFocus', () => {
  it('focuses the registered terminal', () => {
    const focus = vi.fn()
    const off = registerTerminalFocus('s1', focus)
    expect(focusTerminal('s1')).toBe(true)
    expect(focus).toHaveBeenCalledOnce()
    off()
    expect(focusTerminal('s1')).toBe(false)
  })

  it('is a no-op without a session', () => {
    expect(focusTerminal(null)).toBe(false)
    expect(focusTerminal('missing')).toBe(false)
  })

  it('a stale unregister does not remove a newer terminal', () => {
    const first = vi.fn()
    const second = vi.fn()
    const offFirst = registerTerminalFocus('s2', first)
    registerTerminalFocus('s2', second)
    offFirst()
    focusTerminal('s2')
    expect(second).toHaveBeenCalledOnce()
    expect(first).not.toHaveBeenCalled()
  })
})
