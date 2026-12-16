import { describe, it, expect, beforeEach } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { planUpload, joinRemotePath } from './local-tree'

describe('planUpload', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'smartcom-upload-'))
  })

  it('sends a single file into the folder being looked at', async () => {
    writeFileSync(join(root, 'a.txt'), 'hello')

    const plan = await planUpload([join(root, 'a.txt')], '/home/me')

    expect(plan.directories).toEqual([])
    expect(plan.files).toEqual([
      { localPath: join(root, 'a.txt'), remotePath: '/home/me/a.txt', size: 5 },
    ])
    expect(plan.bytes).toBe(5)
  })

  it('copies a folder whole, under its own name, empty subfolders included', async () => {
    const top = join(root, 'configs')
    mkdirSync(join(top, 'sub', 'deeper'), { recursive: true })
    mkdirSync(join(top, 'empty'))
    writeFileSync(join(top, 'one.cfg'), '1')
    writeFileSync(join(top, 'sub', 'two.cfg'), '22')
    writeFileSync(join(top, 'sub', 'deeper', 'three.cfg'), '333')

    const plan = await planUpload([top], '/')

    expect(plan.directories).toEqual([
      '/configs',
      '/configs/empty',
      '/configs/sub',
      '/configs/sub/deeper',
    ])
    expect(plan.files.map(file => file.remotePath)).toEqual([
      '/configs/one.cfg',
      '/configs/sub/deeper/three.cfg',
      '/configs/sub/two.cfg',
    ])
    expect(plan.bytes).toBe(6)
  })

  it('lists parents before children so they can be created in order', async () => {
    const top = join(root, 'x')
    mkdirSync(join(top, 'a', 'b', 'c'), { recursive: true })

    const plan = await planUpload([top], '/tmp')

    plan.directories.forEach((directory, index) => {
      const parent = directory.slice(0, directory.lastIndexOf('/'))
      if (parent !== '/tmp') expect(plan.directories.slice(0, index)).toContain(parent)
    })
  })

  it('skips links instead of following them', async () => {
    const top = join(root, 'linked')
    mkdirSync(top)
    writeFileSync(join(top, 'real.txt'), 'r')

    try {
      symlinkSync(root, join(top, 'loop'), 'junction')
    } catch {
      return // Creating links needs rights this machine may not grant.
    }

    const plan = await planUpload([top], '/srv')

    expect(plan.files.map(file => file.remotePath)).toEqual(['/srv/linked/real.txt'])
    expect(plan.skipped).toEqual([join(top, 'loop')])
  })

  it('joins remote paths without doubling the slash', () => {
    expect(joinRemotePath('/', 'a')).toBe('/a')
    expect(joinRemotePath('/etc', 'a')).toBe('/etc/a')
    expect(joinRemotePath('/etc/', 'a')).toBe('/etc/a')
  })
})
