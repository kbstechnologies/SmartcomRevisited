import { describe, expect, it } from 'vitest'
import { contextMenuAction, shouldCopyOnSelect } from './terminal-mouse'

const LEFT = 0
const RIGHT = 2

const drag = (over: Partial<Parameters<typeof shouldCopyOnSelect>[0]> = {}) => ({
  copyOnSelect: true,
  dragging: true,
  button: LEFT,
  selection: 'interface Gi1/0/24',
  ...over,
})

describe('shouldCopyOnSelect', () => {
  it('copies a left-button drag that ends over a highlight', () => {
    expect(shouldCopyOnSelect(drag())).toBe(true)
  })

  // The bug this module exists for. xterm keeps a selection alive through a
  // right mousedown so the context menu can act on it, and copy-on-select
  // leaves the highlight lit for as long as you like. Copying on any mouseup
  // therefore wrote an hour-old highlight back over the clipboard on the very
  // right-click meant to paste something copied elsewhere in Windows.
  it('does not copy on the mouseup that opens the context menu', () => {
    expect(shouldCopyOnSelect(drag({ dragging: false, button: RIGHT }))).toBe(false)
  })

  it('does not copy a right-button release even mid-drag', () => {
    expect(shouldCopyOnSelect(drag({ button: RIGHT }))).toBe(false)
  })

  // A release with no press of our own behind it: the drag began somewhere
  // else, or the pane simply took a stray mouseup.
  it('does not copy a release that no press in this pane opened', () => {
    expect(shouldCopyOnSelect(drag({ dragging: false }))).toBe(false)
  })

  it('leaves the clipboard alone when a click selects nothing', () => {
    expect(shouldCopyOnSelect(drag({ selection: '' }))).toBe(false)
  })

  it('does nothing at all when the setting is off', () => {
    expect(shouldCopyOnSelect(drag({ copyOnSelect: false }))).toBe(false)
  })
})

describe('contextMenuAction', () => {
  // "Right-click still pastes" is what the Settings description promises.
  it('pastes with copy-on-select on, highlight or not', () => {
    expect(contextMenuAction(true, 'still highlighted')).toBe('paste')
    expect(contextMenuAction(true, '')).toBe('paste')
  })

  it('keeps copy-if-selected when copy-on-select is off', () => {
    expect(contextMenuAction(false, 'show run')).toBe('copy')
    expect(contextMenuAction(false, '')).toBe('paste')
  })
})
