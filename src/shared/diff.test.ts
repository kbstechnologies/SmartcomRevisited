import { describe, expect, it } from 'vitest'
import { diffLines } from './diff'

const show = (a: string, b: string) =>
  diffLines(a, b)?.map((l) => ({ same: ' ', left: '-', right: '+' })[l.kind] + l.text)

describe('diffLines', () => {
  it('shows what changed and keeps line numbers', () => {
    expect(show('a\nb\nc', 'a\nx\nc\nd')).toEqual([' a', '-b', '+x', ' c', '+d'])
    expect(diffLines('a\nb', 'b')?.at(-1)).toEqual({ kind: 'same', text: 'b', left: 2, right: 1 })
  })

  it('handles empty, equal and line-ending-only differences', () => {
    expect(show('', '')).toEqual([])
    expect(show('', 'a')).toEqual(['+a'])
    expect(show('a', '')).toEqual(['-a'])
    expect(show('a\r\nb', 'a\nb')).toEqual([' a', ' b'])
  })

  it('rebuilds both sides from any difference', () => {
    let seed = 7
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n
    const text = () => Array.from({ length: random(30) }, () => 'abcd'[random(4)]).join('\n')
    for (let i = 0; i < 200; i++) {
      const [a, b] = [text(), text()]
      const lines = diffLines(a, b)!
      expect(lines.filter((l) => l.kind !== 'right').map((l) => l.text).join('\n')).toBe(a)
      expect(lines.filter((l) => l.kind !== 'left').map((l) => l.text).join('\n')).toBe(b)
    }
  })

  it('gives up on files with nothing in common', () => {
    const many = (p: string) => Array.from({ length: 1500 }, (_, i) => p + i).join('\n')
    expect(diffLines(many('a'), many('b'))).toBeNull()
  })
})
