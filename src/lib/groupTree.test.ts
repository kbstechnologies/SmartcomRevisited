import { describe, expect, it } from 'vitest'
import { groupTree, withDescendants } from './groupTree'

const g = (id: string, parentId?: string) => ({ id, name: id, parentId, sortOrder: 0 })

describe('groupTree', () => {
  it('draws children after their parent', () => {
    const groups = [g('leaf', 'mid'), g('top'), g('mid', 'top'), g('other')]
    expect(groupTree(groups).map((n) => [n.path, n.depth])).toEqual([
      ['top', 0],
      ['top / mid', 1],
      ['top / mid / leaf', 2],
      ['other', 0],
    ])
    expect([...withDescendants('top', groups)].sort()).toEqual(['leaf', 'mid', 'top'])
  })

  it('never hides a group with a missing or looping parent', () => {
    const groups = [g('orphan', 'gone'), g('a', 'b'), g('b', 'a')]
    expect(groupTree(groups).map((n) => n.group.id).sort()).toEqual(['a', 'b', 'orphan'])
  })
})
