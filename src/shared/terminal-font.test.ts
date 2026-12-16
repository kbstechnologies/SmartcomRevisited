import { describe, expect, it } from 'vitest'
import { terminalFontStack } from './terminal-font'

describe('terminalFontStack', () => {
  it('always ends on a monospace fallback', () => {
    expect(terminalFontStack('JetBrains Mono')).toMatch(/Consolas.*monospace$/)
  })

  it('puts the chosen font first, quoted', () => {
    expect(terminalFontStack('JetBrains Mono').startsWith('"JetBrains Mono", ')).toBe(true)
  })

  it('defaults when unset', () => {
    expect(terminalFontStack(undefined).startsWith('"JetBrains Mono"')).toBe(true)
    expect(terminalFontStack('')).toBe(terminalFontStack(undefined))
  })

  it('does not repeat a family', () => {
    const stack = terminalFontStack('Consolas')
    expect(stack.match(/Consolas/g)).toHaveLength(1)
  })

  it('accepts a stack someone typed', () => {
    expect(terminalFontStack('"Fira Code", monospace').startsWith('"Fira Code", ')).toBe(true)
  })
})
