import { describe, expect, it } from 'vitest'
import { buildEditMenuTemplate, type EditMenuParams } from './edit-context-menu'

const allFlags = {
  canUndo: true,
  canRedo: true,
  canCut: true,
  canCopy: true,
  canPaste: true,
  canDelete: true,
  canSelectAll: true,
  canEditRichly: false,
}

const params = (over: Partial<EditMenuParams>): EditMenuParams => ({
  isEditable: false,
  selectionText: '',
  editFlags: allFlags,
  ...over,
})

const roles = (items: ReturnType<typeof buildEditMenuTemplate>) =>
  items.filter((item) => item.role).map((item) => item.role)

describe('buildEditMenuTemplate', () => {
  it('offers Paste in a text box such as the Import SSH key field', () => {
    const items = buildEditMenuTemplate(params({ isEditable: true }))
    expect(roles(items)).toEqual(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'])
    expect(items.find((item) => item.role === 'paste')?.enabled).toBe(true)
  })

  it('greys out what the field cannot do right now', () => {
    const items = buildEditMenuTemplate(
      params({ isEditable: true, editFlags: { ...allFlags, canCut: false, canCopy: false } })
    )
    expect(items.find((item) => item.role === 'cut')?.enabled).toBe(false)
    expect(items.find((item) => item.role === 'paste')?.enabled).toBe(true)
  })

  it('offers only Copy for selected text outside a field', () => {
    expect(roles(buildEditMenuTemplate(params({ selectionText: 'SHA256:abc' })))).toEqual(['copy'])
  })

  it('shows nothing for a plain right-click on the page', () => {
    expect(buildEditMenuTemplate(params({ selectionText: '   ' }))).toEqual([])
  })
})
