import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { LocalRunner, approvalKey, splitArgs } from './local-run'

const tempFile = () => join(mkdtempSync(join(tmpdir(), 'local-run-')), 'approvals.json')

describe('splitArgs', () => {
  it('splits on spaces and keeps quoted parts whole', () => {
    expect(splitArgs('"C:\\My Macros\\login.ahk" {{HOST}}  --fast')).toEqual([
      'C:\\My Macros\\login.ahk',
      '{{HOST}}',
      '--fast',
    ])
  })

  it('keeps an empty quoted argument', () => {
    expect(splitArgs('a "" b')).toEqual(['a', '', 'b'])
  })

  it('refuses an unclosed quote rather than guessing', () => {
    expect(() => splitArgs('"oops')).toThrow(/closing/)
  })
})

describe('LocalRunner approvals', () => {
  it('starts with nothing approved and remembers an approval across restarts', () => {
    const file = tempFile()
    const first = new LocalRunner(file)
    expect(first.isApproved('tool.exe', '-a')).toBe(false)

    first.approve('tool.exe', '-a')
    expect(new LocalRunner(file).isApproved('tool.exe', '-a')).toBe(true)
  })

  it('asks again when the command changes', () => {
    const runner = new LocalRunner(tempFile())
    runner.approve('tool.exe', '-a')
    expect(runner.isApproved('tool.exe', '-b')).toBe(false)
    expect(runner.isApproved('other.exe', '-a')).toBe(false)
  })

  it('treats a damaged approvals file as nothing approved', () => {
    const file = tempFile()
    writeFileSync(file, '{not json')
    expect(new LocalRunner(file).isApproved('tool.exe', '')).toBe(false)
  })

  it('keys on program and arguments separately', () => {
    expect(approvalKey('a b', 'c')).not.toBe(approvalKey('a', 'b c'))
  })
})

describe('LocalRunner.run', () => {
  const node = process.execPath

  it('waits for the program and reports its exit code', async () => {
    const runner = new LocalRunner(tempFile())
    const result = await runner.run(node, ['-e', 'process.exit(3)'], { wait: true, timeoutMs: 20000 })
    expect(result).toEqual({ exitCode: 3, timedOut: false })
  })

  it('stops a program that runs past the time limit', async () => {
    const runner = new LocalRunner(tempFile())
    const result = await runner.run(node, ['-e', 'setTimeout(() => {}, 60000)'], {
      wait: true,
      timeoutMs: 300,
    })
    expect(result.timedOut).toBe(true)
  })

  it('says so when the program does not exist', async () => {
    const runner = new LocalRunner(tempFile())
    await expect(
      runner.run(join(tmpdir(), 'no-such-program-xyz.exe'), [], { wait: true, timeoutMs: 5000 })
    ).rejects.toThrow(/Could not start/)
  })

  it('refuses cmd.exe metacharacters in a batch file argument', async () => {
    const runner = new LocalRunner(tempFile())
    await expect(
      runner.run('C:\\tools\\go.bat', ['a & del x'], { wait: true, timeoutMs: 1000, platform: 'win32' })
    ).rejects.toThrow(/\.bat or \.cmd/)
  })
})
