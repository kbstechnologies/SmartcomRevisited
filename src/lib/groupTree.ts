import type { ConnectionGroup } from '@shared/types'

export interface GroupNode {
  group: ConnectionGroup
  depth: number
  /** Names from the top down, for pickers: `Acme / Production`. */
  path: string
}

/**
 * Groups in drawing order, each after the one it sits inside. A group whose
 * parent is missing, or whose parents form a loop, is drawn at the top level:
 * hiding it would hide its servers.
 */
export function groupTree(groups: ConnectionGroup[]): GroupNode[] {
  const byId = new Map(groups.map((group) => [group.id, group]))
  const isRoot = (group: ConnectionGroup): boolean => {
    const seen = new Set<string | undefined>([group.id])
    for (let at = group.parentId; at; at = byId.get(at)?.parentId) {
      if (seen.has(at)) return true
      seen.add(at)
    }
    return !group.parentId || !byId.has(group.parentId)
  }

  const nodes: GroupNode[] = []
  const add = (group: ConnectionGroup, depth: number, prefix: string) => {
    if (nodes.some((node) => node.group.id === group.id)) return
    const path = prefix + group.name
    nodes.push({ group, depth, path })
    groups
      .filter((child) => child.parentId === group.id && !isRoot(child))
      .forEach((child) => add(child, depth + 1, `${path} / `))
  }
  groups.filter(isRoot).forEach((group) => add(group, 0, ''))
  return nodes
}

/** A group and everything inside it. */
export function withDescendants(id: string, groups: ConnectionGroup[]): Set<string> {
  const found = new Set([id])
  // Items added while iterating a Set are visited too.
  for (const current of found) {
    for (const group of groups) if (group.parentId === current) found.add(group.id!)
  }
  return found
}
