import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron'

/**
 * The right-click menu for text fields.
 *
 * Electron, unlike a browser, has no built-in context menu: right-clicking a
 * text box shows nothing unless the app builds one. So without this, every
 * input in the app — the Import SSH key box, the macro/variable prompts that
 * open over a terminal, profile forms — could not be pasted into by mouse.
 *
 * The terminal is not affected: Terminal.tsx calls `preventDefault()` on its
 * own `contextmenu` event (right-click = copy/paste to the session), and a
 * prevented event never reaches the main process. Neither are the pane tabs
 * or macro buttons, which do the same for their own menus.
 *
 * Kept free of runtime Electron imports so it can be unit-tested in node.
 */
export type EditMenuParams = Pick<ContextMenuParams, 'isEditable' | 'selectionText' | 'editFlags'>

export function buildEditMenuTemplate(params: EditMenuParams): MenuItemConstructorOptions[] {
  const flags = params.editFlags
  const hasSelection = params.selectionText.trim().length > 0

  if (params.isEditable) {
    return [
      { role: 'undo', enabled: flags.canUndo },
      { role: 'redo', enabled: flags.canRedo },
      { type: 'separator' },
      { role: 'cut', enabled: flags.canCut },
      { role: 'copy', enabled: flags.canCopy },
      { role: 'paste', enabled: flags.canPaste },
      { type: 'separator' },
      { role: 'selectAll', enabled: flags.canSelectAll },
    ]
  }

  // Selected text on a page (an error message, a fingerprint) can be copied.
  if (hasSelection) return [{ role: 'copy', enabled: flags.canCopy }]

  return []
}
