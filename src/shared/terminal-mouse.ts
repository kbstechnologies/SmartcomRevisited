/**
 * What the mouse means in a terminal pane.
 *
 * The rules are PuTTY's, and they interlock in a way that is easy to get wrong
 * — the two decisions here were a single bug between them:
 *
 *  - **Copy-on-select already copied.** A highlight reaches the clipboard on
 *    mouseup, and the highlight is deliberately left on screen afterwards so
 *    you can see what you took. That makes "right-click copies the selection"
 *    both redundant and destructive: the selection is still there an hour
 *    later, so right-click re-copied stale terminal text — over whatever had
 *    since been copied in another Windows application — instead of pasting.
 *    The Settings description has always said "Right-click still pastes"; this
 *    is what makes it true.
 *
 *  - **A right mousedown is not a selection.** xterm keeps the selection alive
 *    through `button === 2` on purpose, so that a context menu can act on it.
 *    A mouseup handler that only asks "is anything selected?" therefore fires
 *    on the right-click too, and writes that stale highlight back over the
 *    clipboard. Copy-on-select has to require a left-button drag that started
 *    in this pane.
 *
 * Kept out of the component because nothing here needs a DOM, and the
 * behaviour is worth asserting rather than describing.
 */

/** Left button, as `MouseEvent.button` numbers it. */
const PRIMARY_BUTTON = 0

export interface CopyOnSelectGesture {
  /** The `copyOnSelect` setting, already defaulted. */
  copyOnSelect: boolean
  /** Whether a left-button press in this pane opened the drag being released. */
  dragging: boolean
  /** `MouseEvent.button` of the release. */
  button: number
  /** `xterm.getSelection()` at the moment of release. */
  selection: string
}

/**
 * Whether a mouseup should put the selection on the clipboard.
 *
 * An empty selection is ignored, so a plain click to focus a pane never
 * clobbers a clipboard filled elsewhere.
 */
export function shouldCopyOnSelect(gesture: CopyOnSelectGesture): boolean {
  if (!gesture.copyOnSelect) return false
  if (!gesture.dragging) return false
  if (gesture.button !== PRIMARY_BUTTON) return false
  return gesture.selection.length > 0
}

/**
 * `paste` also clears the highlight: it has been consumed, and leaving it lit
 * is what let it come back to haunt the next right-click.
 */
export type ContextMenuAction = 'copy' | 'paste'

/**
 * What a right-click does.
 *
 * With copy-on-select off, right-click is the only mouse copy there is, so it
 * keeps the Windows-console convention — copy if something is selected, paste
 * if nothing is. With it on, right-click always pastes.
 */
export function contextMenuAction(copyOnSelect: boolean, selection: string): ContextMenuAction {
  if (copyOnSelect) return 'paste'
  return selection.length > 0 ? 'copy' : 'paste'
}
