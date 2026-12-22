import { describe, it, expect, beforeEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  MAX_DOWNLOAD_FILES,
  makeLocalDirectories,
  planDownload,
  type RemoteTreeEntry,
} from './remote-tree'

/**
 * Folder downloads: the walk on the host and where things land locally.
 *
 * The host is a map of path → listing, so the rules are tested without one:
 * a folder comes whole under its own name, nothing already on disk is mixed
 * into or replaced, links inside are skipped, and a runaway tree stops.
 */

const file = (name: string, size = 1): RemoteTreeEntry => ({
  name,
  isDirectory: false,
  isSymlink: false,
  size,
})
const folder = (name: string): RemoteTreeEntry => ({
  name,
  isDirectory: true,
  isSymlink: false,
  size: 4096,
})
const link = (name: string): RemoteTreeEntry => ({
  name,
  isDirectory: false,
  isSymlink: true,
  size: 0,
})

const host =
  (tree: Record<string, RemoteTreeEntry[]>) =>
  async (remotePath: string): Promise<RemoteTreeEntry[]> => {
    const listing = tree[remotePath]
    if (!listing) throw new Error(`Cannot open ${remotePath}: Permission denied`)
    return listing
  }

describe('planDownload', () => {
  let local: string

  beforeEach(() => {
    local = mkdtempSync(join(tmpdir(), 'smartcom-download-'))
  })

  it('brings a folder whole, under its own name, empty subfolders included', async () => {
    const plan = await planDownload(
      [{ remotePath: '/etc/app', name: 'app', isDirectory: true, size: 0 }],
      local,
      host({
        '/etc/app': [file('one.cfg', 1), folder('sub'), folder('empty'), file('.', 0)],
        '/etc/app/sub': [folder('deeper'), file('two.cfg', 2)],
        '/etc/app/sub/deeper': [file('three.cfg', 3)],
        '/etc/app/empty': [],
      })
    )

    expect(plan.directories).toEqual([
      join(local, 'app'),
      join(local, 'app', 'empty'),
      join(local, 'app', 'sub'),
      join(local, 'app', 'sub', 'deeper'),
    ])
    expect(plan.files).toEqual([
      { remotePath: '/etc/app/one.cfg', localPath: join(local, 'app', 'one.cfg'), size: 1 },
      {
        remotePath: '/etc/app/sub/deeper/three.cfg',
        localPath: join(local, 'app', 'sub', 'deeper', 'three.cfg'),
        size: 3,
      },
      { remotePath: '/etc/app/sub/two.cfg', localPath: join(local, 'app', 'sub', 'two.cfg'), size: 2 },
    ])
    expect(plan.bytes).toBe(6)
  })

  it('saves alongside a folder that is already there instead of mixing into it', async () => {
    mkdirSync(join(local, 'app'))

    const plan = await planDownload(
      [{ remotePath: '/etc/app', name: 'app', isDirectory: true, size: 0 }],
      local,
      host({ '/etc/app': [file('one.cfg')] })
    )

    expect(plan.directories[0]).toBe(join(local, 'app (2)'))
    expect(plan.files[0].localPath).toBe(join(local, 'app (2)', 'one.cfg'))
  })

  it('takes plain files and folders in one go', async () => {
    const plan = await planDownload(
      [
        { remotePath: '/var/log/syslog', name: 'syslog', size: 10 },
        { remotePath: '/var/log/nginx', name: 'nginx', isDirectory: true, size: 0 },
      ],
      local,
      host({ '/var/log/nginx': [file('access.log', 5)] })
    )

    expect(plan.files.map(item => item.localPath)).toEqual([
      join(local, 'syslog'),
      join(local, 'nginx', 'access.log'),
    ])
    expect(plan.bytes).toBe(15)
  })

  it('skips links inside a folder rather than following them', async () => {
    const plan = await planDownload(
      [{ remotePath: '/srv', name: 'srv', isDirectory: true, size: 0 }],
      local,
      host({ '/srv': [file('real.txt'), link('loop')] })
    )

    expect(plan.files.map(item => item.remotePath)).toEqual(['/srv/real.txt'])
    expect(plan.skipped).toEqual(['/srv/loop'])
  })

  it('leaves out a folder it may not read and says which', async () => {
    const plan = await planDownload(
      [{ remotePath: '/root', name: 'root', isDirectory: true, size: 0 }],
      local,
      host({ '/root': [file('a.txt'), folder('secret')] })
    )

    expect(plan.files).toHaveLength(1)
    expect(plan.unreadable.map(item => item.remotePath)).toEqual(['/root/secret'])
  })

  it('keeps names from the host inside the chosen folder', async () => {
    const plan = await planDownload(
      [{ remotePath: '/x', name: 'x', isDirectory: true, size: 0 }],
      local,
      host({ '/x': [file('..\\..\\startup.bat'), file('a:b'), file('ab')] })
    )

    for (const item of plan.files) expect(item.localPath.startsWith(join(local, 'x'))).toBe(true)
    // `a:b` cleans up to `ab`, which the real `ab` also wants: one gets a (2).
    expect(new Set(plan.files.map(item => item.localPath)).size).toBe(plan.files.length)
  })

  it('refuses a root with no name of its own', async () => {
    await expect(
      planDownload([{ remotePath: '/', name: '', isDirectory: true, size: 0 }], local, host({}))
    ).rejects.toThrow(/cannot be downloaded as a whole/)
  })

  it('stops a tree that is far too big', async () => {
    const many = Array.from({ length: MAX_DOWNLOAD_FILES + 1 }, (_, index) => file(`f${index}`))

    await expect(
      planDownload(
        [{ remotePath: '/big', name: 'big', isDirectory: true, size: 0 }],
        local,
        host({ '/big': many })
      )
    ).rejects.toThrow(/more than/)
  })

  it('creates the planned folders on disk', async () => {
    const plan = await planDownload(
      [{ remotePath: '/a', name: 'a', isDirectory: true, size: 0 }],
      local,
      host({ '/a': [folder('b')], '/a/b': [] })
    )

    await makeLocalDirectories(plan.directories)

    expect(existsSync(join(local, 'a', 'b'))).toBe(true)
    expect(statSync(join(local, 'a', 'b')).isDirectory()).toBe(true)
  })
})
