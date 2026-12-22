import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import net from 'net'
import { Client, type SFTPWrapper } from 'ssh2'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { SyncOptions } from '../../src/shared/files'
import { execOn, shellQuote } from '../remote-exec'
import { LocalSide, SftpSide, type FileSide } from './file-side'
import {
  assertDeletable,
  changeMode,
  compareTrees,
  matcher,
  planCopy,
  planSync,
  readText,
  remove,
  runCopy,
  runSync,
  walk,
  writeText,
} from './file-ops'

const local = new LocalSide()
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'smartcom-files-'))
  mkdirSync(join(root, 'a', 'sub'), { recursive: true })
  mkdirSync(join(root, 'a', 'empty'))
  mkdirSync(join(root, 'b'))
  writeFileSync(join(root, 'a', 'one.txt'), 'one')
  writeFileSync(join(root, 'a', 'sub', 'two.txt'), 'two')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const options = (extra: Partial<SyncOptions> = {}): SyncOptions => ({
  direction: 'left-to-right',
  deleteExtra: false,
  compareBy: 'time',
  exclude: [],
  ...extra,
})
const at = (name: string) => ({ side: local as FileSide, path: join(root, name) })
const sync = async (extra: Partial<SyncOptions> = {}) => {
  const o = options(extra)
  const plan = planSync(await compareTrees(at('a'), at('b'), o), o)
  expect(await runSync(at('a'), at('b'), plan.actions)).toEqual([])
  return plan
}

describe('patterns', () => {
  it('match names anywhere, and paths from the top', () => {
    const test = matcher(['node_modules', '*.log', 'build/out'])
    expect(['x/node_modules/y', 'a.log', 'x/a.log', 'build/out/z'].every(test)).toBe(true)
    expect(['node_modules2', 'a.log.txt', 'x/build/out'].some(test)).toBe(false)
  })
})

describe('deleting', () => {
  it('refuses filesystems, system folders and relative paths', () => {
    for (const path of ['/', '//', '', '/etc', '/etc/', '/usr', 'C:\\', 'c:', '/a/../etc', '.', '/home/x/..']) {
      expect(() => assertDeletable(path), path).toThrow()
    }
    for (const path of ['/etc/app', '/home/me/x', 'C:\\temp\\x', '/data', '/a..b']) {
      expect(() => assertDeletable(path), path).not.toThrow()
    }
  })
})

describe('sync', () => {
  it('copies what is missing, then finds nothing to do', async () => {
    const plan = await sync()
    expect(plan.actions.map((a) => `${a.kind} ${a.path}`)).toEqual([
      'mkdir empty',
      'copy one.txt',
      'mkdir sub',
      'copy sub/two.txt',
    ])
    expect((await sync()).actions).toEqual([])
    expect((await sync({ compareBy: 'content' })).actions).toEqual([])
  })

  it('leaves extra files unless told to delete them', async () => {
    await sync()
    mkdirSync(join(root, 'b', 'old'))
    writeFileSync(join(root, 'b', 'old', 'x'), 'x')
    expect((await sync()).skipped.map((s) => s.path)).toEqual(['old', 'old/x'])
    await sync({ deleteExtra: true })
    expect([...(await walk(local, join(root, 'b'))).keys()]).not.toContain('old')
  })

  it('takes the newer side both ways and never deletes', async () => {
    await sync()
    writeFileSync(join(root, 'b', 'one.txt'), 'newer')
    utimesSync(join(root, 'b', 'one.txt'), new Date(), new Date(Date.now() + 60_000))
    writeFileSync(join(root, 'a', 'only-a'), '')
    await sync({ direction: 'both', deleteExtra: true })
    expect(readFileSync(join(root, 'a', 'one.txt'), 'utf8')).toBe('newer')
    expect(statSync(join(root, 'b', 'only-a')).size).toBe(0)
  })

  it('content comparison sees a change that kept its size and time', async () => {
    await sync()
    const { mtime } = statSync(join(root, 'a', 'one.txt'))
    writeFileSync(join(root, 'b', 'one.txt'), 'eno')
    utimesSync(join(root, 'b', 'one.txt'), mtime, mtime)
    expect((await sync()).actions).toEqual([])
    expect((await sync({ compareBy: 'content' })).actions.map((a) => a.path)).toEqual(['one.txt'])
  })
})

describe('copying', () => {
  it('will not copy a folder into itself', async () => {
    await expect(
      planCopy(local, [join(root, 'a')], local, join(root, 'a', 'sub'), { sameSide: true })
    ).rejects.toThrow(/into itself/)
  })

  it('reports what is in the way and can leave it alone', async () => {
    writeFileSync(join(root, 'b', 'one.txt'), 'mine')
    const plan = await planCopy(local, [join(root, 'a', 'one.txt')], local, join(root, 'b'), {
      sameSide: true,
    })
    expect(plan.conflicts).toHaveLength(1)
    await runCopy(local, local, plan, 'skip')
    expect(readFileSync(join(root, 'b', 'one.txt'), 'utf8')).toBe('mine')
    await runCopy(local, local, plan, 'overwrite')
    expect(readFileSync(join(root, 'b', 'one.txt'), 'utf8')).toBe('one')
  })
})

describe('against the test containers', () => {
  let available = false
  const clients: Client[] = []
  const sides: SftpSide[] = []
  const base = `/tmp/smartcom ops' ${process.pid}`

  beforeAll(async () => {
    const reachable = await new Promise<boolean>((resolve) => {
      const probe = net.connect(2222, '127.0.0.1')
      probe.once('error', () => resolve(false))
      probe.once('connect', () => (probe.destroy(), resolve(true)))
    })
    if (!reachable && process.env.SMARTCOM_SSH_TESTS !== '1') return
    for (const port of [2222, 2223]) {
      const client = new Client()
      await new Promise<void>((resolve, reject) => {
        client.once('ready', resolve).once('error', reject)
        client.connect({ host: '127.0.0.1', port, username: 'testuser', password: 'testpass' })
      })
      client.setNoDelay(true)
      const sftp = await new Promise<SFTPWrapper>((resolve, reject) =>
        client.sftp((error, value) => (error ? reject(error) : resolve(value)))
      )
      clients.push(client)
      const side = new SftpSide(sftp, `host${port}`)
      sides.push(side)
      await side.mkdir(base)
    }
    available = true
  })
  afterAll(async () => {
    for (const client of clients) {
      await execOn(client, `rm -rf ${shellQuote(base)}`)
      client.end()
    }
  })

  it('copies up, across servers and back without a byte changing', async (ctx) => {
    if (!available) ctx.skip()
    const data = Buffer.alloc(3_000_001)
    for (let i = 0; i < data.length; i++) data[i] = (i * 31 + (i >> 8)) & 255
    writeFileSync(join(root, 'a', 'big.bin'), data)
    const [first, second] = sides

    const copy = async (from: FileSide, source: string, to: FileSide, target: string) => {
      const plan = await planCopy(from, [source], to, target, { sameSide: false })
      expect((await runCopy(from, to, plan, 'overwrite')).errors).toEqual([])
    }
    await copy(local, join(root, 'a'), first, base)
    await first.chmod(`${base}/a/one.txt`, 0o600)
    await copy(first, `${base}/a`, second, base)
    expect((await second.stat(`${base}/a/one.txt`))?.mode).toBe(0o600)
    await copy(second, `${base}/a`, local, join(root, 'b'))
    expect(readFileSync(join(root, 'b', 'a', 'big.bin')).equals(data)).toBe(true)

    const o = options({ compareBy: 'content' })
    const differences = await compareTrees(at('a'), { side: second, path: `${base}/a` }, o)
    expect(differences.every((d) => d.state === 'same')).toBe(true)
  }, 30_000)

  it('changes permissions, renames safely, and deletes a link without its target', async (ctx) => {
    if (!available) ctx.skip()
    const [side] = sides
    const dir = `${base}/work`
    await execOn(
      clients[0],
      `mkdir -p ${shellQuote(dir + '/in')} && cd ${shellQuote(dir)} && echo x > in/f && echo keep > ../outside && ln -s ../outside link && ln -s .. up`
    )
    await changeMode(side, dir, 0o640, true)
    expect((await side.stat(`${dir}/in`))?.mode).toBe(0o750)
    expect((await side.stat(`${dir}/in/f`))?.mode).toBe(0o640)
    expect((await side.stat(`${base}/outside`))?.mode).not.toBe(0o640)

    await expect(side.rename(`${dir}/in/f`, `${base}/outside`)).rejects.toThrow(/already exists/)
    await side.rename(`${dir}/in/f`, `${dir}/g`)
    await remove(side, dir)
    expect(await side.lstat(dir)).toBeNull()
    expect((await readText(side, `${base}/outside`)).text).toBe('keep\n')
  })

  it('saves an edit, but not over somebody else’s', async (ctx) => {
    if (!available) ctx.skip()
    const [side] = sides
    const path = `${base}/app.conf`
    await execOn(clients[0], `printf 'a=1\\n' > ${shellQuote(path)}; chmod 604 ${shellQuote(path)}`)
    const opened = await readText(side, path)
    const saved = await writeText(side, path, 'a=2 é\n', opened)
    expect(saved.mode).toBe(0o604)
    await execOn(clients[0], `echo other >> ${shellQuote(path)}`)
    await expect(writeText(side, path, 'a=3\n', saved)).rejects.toThrow(/changed by someone else/)
    await execOn(clients[0], `head -c 100 /dev/urandom > ${shellQuote(path)}`)
    await expect(readText(side, path)).rejects.toThrow(/not a UTF-8/)
    await expect(readText(side, '/etc/shadow')).rejects.toThrow(/permission denied/)
  })

  it('runs commands with a limit on time and output', async (ctx) => {
    if (!available) ctx.skip()
    const [client] = clients
    expect(await execOn(client, 'cat; echo bad >&2; exit 3', { stdin: 'in' })).toMatchObject({
      code: 3,
      stdout: 'in',
      stderr: 'bad\n',
      timedOut: false,
    })
    const slow = await execOn(client, 'sleep 20', { timeoutMs: 300 })
    expect(slow.timedOut).toBe(true)
    expect(slow.durationMs).toBeLessThan(3000)
    const loud = await execOn(client, 'yes | head -c 500000', { maxBytes: 1000 })
    expect([loud.stdout.length, loud.truncated]).toEqual([1000, true])
    const cancel = new AbortController()
    setTimeout(() => cancel.abort(), 100)
    await expect(execOn(client, 'sleep 20', { signal: cancel.signal })).rejects.toThrow('Cancelled')
  })
})
