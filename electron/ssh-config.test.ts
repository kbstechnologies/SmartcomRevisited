import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Profile } from '../src/shared/types'
import { AuthPrompts } from './auth-prompts'
import { importSshConfig, readSshConfig } from './ssh-config'

let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'smartcom-config-'))
  mkdirSync(join(directory, 'conf.d'))
  writeFileSync(
    join(directory, 'config'),
    `Include conf.d/*.conf
Host web db
  HostName %h.internal
  ProxyJump bastion
Host web
  User=never-used
Host *.lab !secret.lab
  User lab
Host secret.lab
  Port 2200
Host cloud
  HostName i-0123456789abcdef0
  ProxyCommand sh -c "aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters 'portNumber=%p' --region eu-west-1 --profile work"
Host odd
  ProxyCommand nc -X 5 %h %p
Host loop
  ProxyJump loop
Host two
  ProxyJump bastion,root@10.9.9.9:2022
Host *
  User everyone
  IdentityFile ~/.ssh/id_ed25519
`
  )
  writeFileSync(join(directory, 'conf.d', 'a.conf'), 'Host bastion\n  HostName 1.2.3.4\n  User ops\n')
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

const read = () => new Map(readSshConfig(join(directory, 'config')).map((h) => [h.alias, h]))

describe('SSH config', () => {
  it('does not offer back the servers written for VS Code', () => {
    writeFileSync(join(directory, 'smartcom_config'), 'Host smartcom-web-1\n  Port 40000\n')
    writeFileSync(join(directory, 'config'), 'Include smartcom_config\nHost web\n  User w\n')
    expect([...read().keys()]).toEqual(['web'])
  })

  it('takes the first value that applies, through includes and patterns', () => {
    const hosts = read()
    expect(hosts.get('web')).toMatchObject({
      host: 'web.internal',
      user: 'never-used',
      jumps: ['bastion'],
    })
    expect(hosts.get('db')?.user).toBe('everyone')
    expect(hosts.get('bastion')).toMatchObject({ host: '1.2.3.4', user: 'ops' })
    expect(hosts.get('secret.lab')).toMatchObject({ user: 'everyone', port: 2200 })
    expect(hosts.get('web')?.identityFile).toMatch(/id_ed25519$/)
    expect([...hosts.keys()].some((name) => name.includes('*'))).toBe(false)
  })

  it('recognises Session Manager and refuses other proxy commands', () => {
    const hosts = read()
    expect(hosts.get('cloud')?.ssm).toEqual({
      instanceId: 'i-0123456789abcdef0',
      awsProfile: 'work',
      region: 'eu-west-1',
    })
    expect(hosts.get('odd')?.problem).toMatch(/ProxyCommand/)
  })

  it('imports with jump hosts linked, and says what it left out', () => {
    const saved: Profile[] = []
    const result = importSshConfig(
      [...read().values()],
      ['web', 'two', 'odd', 'loop', 'cloud'],
      [],
      undefined,
      (profile) => {
        const row = { ...profile, id: `id-${profile.name}` }
        saved.push(row)
        return row
      }
    )
    expect(result.imported).toEqual(['bastion', 'web', 'root@10.9.9.9:2022', 'two', 'cloud'])
    expect(result.skipped.map((s) => s.alias)).toEqual(['odd', 'loop'])
    expect(saved.find((p) => p.name === 'two')?.route).toEqual({
      kind: 'jump',
      hops: ['id-bastion', 'id-root@10.9.9.9:2022'],
    })
    expect(saved.find((p) => p.name === 'root@10.9.9.9:2022')).toMatchObject({
      host: '10.9.9.9',
      port: 2022,
      username: 'root',
    })
  })
})

describe('AuthPrompts', () => {
  it('asks one question at a time and ignores a stale answer', async () => {
    const show = vi.fn()
    const prompts = new AuthPrompts(show)
    const question = (title: string) => ({ title, prompts: [{ label: 'Code', secret: false }] })
    const first = prompts.ask(question('one'))
    const second = prompts.ask(question('two'))
    await vi.waitFor(() => expect(prompts.pending()?.title).toBe('one'))
    const { requestId } = prompts.pending()!
    expect(prompts.answer('other', ['x'])).toBe(false)
    expect(prompts.answer(requestId, ['111'])).toBe(true)
    expect(await first).toEqual(['111'])
    await vi.waitFor(() => expect(prompts.pending()?.title).toBe('two'))
    expect(prompts.answer(requestId, ['111'])).toBe(false)
    prompts.answer(prompts.pending()!.requestId, null)
    expect(await second).toBeNull()
    expect(show).toHaveBeenLastCalledWith(null)
  })
})
