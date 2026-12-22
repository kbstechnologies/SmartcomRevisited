export interface DiffLine {
  kind: 'same' | 'left' | 'right'
  text: string
  /** 1-based line numbers on each side, where the line exists. */
  left?: number
  right?: number
}

/** Past this many edits the files have little in common and a line diff says nothing. */
const MAX_EDITS = 2000

/** Line-by-line difference of two texts (Myers). Null when they differ too much. */
export function diffLines(leftText: string, rightText: string): DiffLine[] | null {
  const split = (text: string) => (text === '' ? [] : text.replace(/\r\n/g, '\n').split('\n'))
  const a = split(leftText)
  const b = split(rightText)

  const max = Math.min(a.length + b.length, MAX_EDITS)
  const at = new Map<number, number>([[1, 0]])
  const trail: Array<Map<number, number>> = []
  let found = false

  search: for (let d = 0; d <= max; d++) {
    trail.push(new Map(at))
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && (at.get(k - 1) ?? -1) < (at.get(k + 1) ?? -1))
      let x = down ? (at.get(k + 1) ?? 0) : (at.get(k - 1) ?? 0) + 1
      let y = x - k
      while (x < a.length && y < b.length && a[x] === b[y]) {
        x++
        y++
      }
      at.set(k, x)
      if (x >= a.length && y >= b.length) {
        found = true
        break search
      }
    }
  }
  if (!found) return null

  const lines: DiffLine[] = []
  let x = a.length
  let y = b.length
  for (let d = trail.length - 1; d >= 0; d--) {
    const before = trail[d]
    const k = x - y
    const down = k === -d || (k !== d && (before.get(k - 1) ?? -1) < (before.get(k + 1) ?? -1))
    const previousK = down ? k + 1 : k - 1
    const previousX = before.get(previousK) ?? 0
    const previousY = previousX - previousK
    while (x > previousX && y > previousY && x > 0 && y > 0) {
      lines.push({ kind: 'same', text: a[x - 1], left: x, right: y })
      x--
      y--
    }
    if (d === 0) break
    if (down) lines.push({ kind: 'right', text: b[y - 1], right: y })
    else lines.push({ kind: 'left', text: a[x - 1], left: x })
    x = previousX
    y = previousY
  }
  return lines.reverse()
}
