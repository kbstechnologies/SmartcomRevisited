import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { createAwsApi, signChannelUrl, type AwsApi } from './aws-api'
import { AwsService, explainAwsError, parseAwsIni } from './aws-service'

const CONFIG = `
[default]
region = us-west-2
s3 =
  max_concurrent_requests = 20
[profile work]
sso_session = corp
sso_account_id = 111122223333
sso_role_name = Admin
region = us-east-1 # main
[sso-session corp]
sso_start_url = https://corp.awsapps.com/start
sso_region = us-east-2
[profile deploy]
role_arn = arn:aws:iam::444455556666:role/Deploy
source_profile = work
mfa_serial = arn:aws:iam::444455556666:mfa/me
region = eu-west-1
[profile loop-a]
role_arn = arn:a
source_profile = loop-b
[profile loop-b]
role_arn = arn:b
source_profile = loop-a
`
const CREDENTIALS = `
[default]
aws_access_key_id = AKIADEFAULT
aws_secret_access_key = abc/def=ghi
`

let directory: string
let vault: Map<string, string>
let clock: number
let api: { [K in keyof AwsApi]: Mock<any[], any> }
let sso: { token: Mock<any[], any>; status: Mock<any[], any>; signOut: Mock<any[], any> }
let askMfa: Mock<any[], any>
let service: AwsService

const issued = (id: string) => ({
  accessKeyId: id,
  secretAccessKey: 's',
  sessionToken: 't',
  expiration: new Date(clock + 3600_000),
})

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'smartcom-aws-'))
  writeFileSync(join(directory, 'config'), CONFIG)
  writeFileSync(join(directory, 'credentials'), CREDENTIALS)
  vault = new Map()
  clock = Date.parse('2026-12-22T12:00:00Z')
  askMfa = vi.fn(async () => ' 123456 ')
  sso = {
    token: vi.fn(async () => ({ accessToken: 'sso-token', expiresAt: '' })),
    status: vi.fn(async () => ({ state: 'valid' })),
    signOut: vi.fn(async () => undefined),
  }
  api = {
    startSession: vi.fn(),
    resumeSession: vi.fn(),
    terminateSession: vi.fn(),
    generateDataKey: vi.fn(),
    listAccounts: vi.fn(async () => [{ accountId: '999988887777', name: 'Data' }]),
    listEc2: vi.fn(async () => []),
    listSsm: vi.fn(async () => []),
    roleCredentials: vi.fn(async () => issued('FROM-SSO')),
    listSsoRoles: vi.fn(),
    assumeRole: vi.fn(async () => issued('FROM-ROLE')),
    sessionToken: vi.fn(async () => issued('FROM-MFA')),
    callerIdentity: vi.fn(async () => ({ accountId: '1', arn: 'arn' })),
  }
  service = new AwsService({
    api: api as unknown as AwsApi,
    sso: sso as never,
    secrets: {
      get: async (key) => vault.get(key) ?? null,
      set: async (key, value) => void vault.set(key, value),
      delete: async (key) => void vault.delete(key),
    },
    storePath: join(directory, 'aws-profiles.json'),
    awsDir: directory,
    askMfa: askMfa as never,
    now: () => clock,
  })
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

const yes = { interactive: true }
const no = { interactive: false }

describe('profiles', () => {
  it('reads the AWS file format, comments and nested blocks included', () => {
    const parsed = parseAwsIni(CONFIG)
    expect(parsed.get('profile work')?.region).toBe('us-east-1')
    expect(parsed.get('default')).toEqual({ region: 'us-west-2', s3: '' })
    expect(parseAwsIni(CREDENTIALS).get('default')?.aws_secret_access_key).toBe('abc/def=ghi')
  })

  it('lists both sources without ever including a secret', async () => {
    await service.saveProfile(
      { kind: 'keys', name: 'client', region: 'us-east-1' },
      { accessKeyId: 'AKIACLIENT', secretAccessKey: 'very-secret' }
    )
    const list = await service.listProfiles()
    expect(list.map((p) => [p.name, p.source, p.kind])).toEqual([
      ['client', 'smartcom', 'keys'],
      ['default', 'file', 'keys'],
      ['deploy', 'file', 'role'],
      ['loop-a', 'file', 'role'],
      ['loop-b', 'file', 'role'],
      ['work', 'file', 'sso'],
    ])
    expect(JSON.stringify(list)).not.toMatch(/very-secret|abc\/def|AKIA/)
    await expect(
      service.saveProfile({ kind: 'keys', name: 'work', region: 'us-east-1' })
    ).rejects.toThrow(/already a profile/)
  })

  it('removes the key along with the profile', async () => {
    await service.saveProfile(
      { kind: 'keys', name: 'client', region: 'us-east-1' },
      { accessKeyId: 'a', secretAccessKey: 'b' }
    )
    await service.deleteProfile('client')
    expect(vault.size).toBe(0)
    expect(service.managed()).toEqual([])
  })
})

describe('credentials', () => {
  it('uses the named SSO session, once, until the credentials run out', async () => {
    await Promise.all([service.credentials('work', yes), service.credentials('work', yes)])
    await service.credentials('work', yes)
    expect(sso.token).toHaveBeenCalledTimes(1)
    expect(sso.token.mock.calls[0].slice(0, 2)).toEqual([
      'https://corp.awsapps.com/start',
      'us-east-2',
    ])
    clock += 3600_000
    await service.credentials('work', yes)
    expect(api.roleCredentials).toHaveBeenCalledTimes(2)
  })

  it('signs in again when the portal has ended the session early', async () => {
    api.roleCredentials.mockRejectedValueOnce(
      Object.assign(new Error('no'), { name: 'UnauthorizedException' })
    )
    await service.credentials('work', yes)
    expect(sso.token.mock.calls[1][2].force).toBe(true)
  })

  it('assumes a role on top of SSO, asking for the MFA code', async () => {
    expect((await service.credentials('deploy', yes)).accessKeyId).toBe('FROM-ROLE')
    expect(askMfa).toHaveBeenCalledWith('arn:aws:iam::444455556666:mfa/me', 'deploy')
    const [region, base, input] = api.assumeRole.mock.calls[0]
    expect([region, base.accessKeyId, input.mfaCode]).toEqual(['eu-west-1', 'FROM-SSO', '123456'])
  })

  it('never prompts for unattended work, and stops when the person cancels', async () => {
    await expect(service.credentials('deploy', no)).rejects.toThrow(/needs an MFA code/)
    expect(askMfa).not.toHaveBeenCalled()
    askMfa.mockResolvedValueOnce(null)
    await expect(service.credentials('deploy', yes)).rejects.toThrow(/cancelled/)
  })

  it('names a loop and a profile that does not exist', async () => {
    await expect(service.credentials('loop-a', yes)).rejects.toThrow(/loop-a → loop-b → loop-a/)
    await expect(service.credentials('nope', yes)).rejects.toThrow(/no AWS profile/)
  })
})

describe('discovery', () => {
  it('joins EC2 with Systems Manager and keeps on-premises servers', async () => {
    api.listEc2.mockResolvedValueOnce([
      { instanceId: 'i-1', state: 'running', tags: { Name: 'web' } },
      { instanceId: 'i-2', state: 'terminated', tags: {} },
      { instanceId: 'i-3', state: 'running', tags: {} },
    ])
    api.listSsm.mockResolvedValueOnce([
      { instanceId: 'i-1', online: true, platform: 'Ubuntu 24.04' },
      { instanceId: 'mi-9', online: true, name: 'office', ip: '10.0.0.9' },
    ])
    const { instances, problems } = await service.discover('default', ['us-west-2'], no)
    expect(problems).toEqual([])
    expect(instances.map((i) => [i.name, i.ssmOnline])).toEqual([
      ['i-3', false],
      ['office', true],
      ['web', true],
    ])
  })

  it('reports a refusal instead of showing an empty list', async () => {
    api.listEc2.mockRejectedValueOnce(
      Object.assign(new Error('not allowed'), { name: 'UnauthorizedOperation' })
    )
    const { problems } = await service.discover('default', ['us-west-2'], no)
    expect(problems[0]).toMatch(/EC2 in us-west-2: AWS refused/)
  })

  it('explains an offline instance', () => {
    const error = Object.assign(new Error('x'), { name: 'TargetNotConnected' })
    expect(explainAwsError(error, 'i-1').message).toMatch(/i-1 is not connected to Session/)
  })
})

/** The real SDK, against a local server: checks what goes on the wire. */
describe('AWS API calls', () => {
  let server: Server
  let real: AwsApi
  const requests: Array<{ target?: string; body: string; auth?: string }> = []
  const keys = { accessKeyId: 'AKIATEST', secretAccessKey: 'secret', sessionToken: 'session' }

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        const target = request.headers['x-amz-target'] as string | undefined
        requests.push({ target, body, auth: request.headers.authorization })
        if (target?.endsWith('StartSession')) {
          response.setHeader('content-type', 'application/x-amz-json-1.1')
          response.end(JSON.stringify({ SessionId: 's-1', StreamUrl: 'wss://x', TokenValue: 'tok' }))
        } else if (target?.endsWith('ListAccounts')) {
          const second = body.includes('more')
          response.setHeader('content-type', 'application/x-amz-json-1.1')
          response.end(
            JSON.stringify(
              second
                ? { Accounts: [{ Id: '3', Name: 'Data', Status: 'ACTIVE' }] }
                : {
                    Accounts: [
                      { Id: '1', Name: 'Core', Status: 'ACTIVE' },
                      { Id: '2', Name: 'Gone', Status: 'SUSPENDED' },
                    ],
                    NextToken: 'more',
                  }
            )
          )
        } else if (body.includes('Action=DescribeInstances')) {
          const second = body.includes('NextToken=more')
          response.setHeader('content-type', 'text/xml')
          response.end(
            `<DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><reservationSet><item><ownerId>111122223333</ownerId><instancesSet><item><instanceId>${second ? 'i-2' : 'i-1'}</instanceId><instanceState><name>running</name></instanceState><tagSet><item><key>Name</key><value>web</value></item></tagSet></item></instancesSet></item></reservationSet>${second ? '' : '<nextToken>more</nextToken>'}</DescribeInstancesResponse>`
          )
        } else {
          response.statusCode = 400
          response.end('{}')
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    real = createAwsApi({ endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
  })
  afterAll(() => void server.close())

  it('starts an SSH session on the right instance and port', async () => {
    expect(await real.startSession('us-east-1', keys, 'i-1', 2222)).toEqual({
      sessionId: 's-1',
      streamUrl: 'wss://x',
      tokenValue: 'tok',
    })
    expect(JSON.parse(requests.at(-1)!.body)).toEqual({
      Target: 'i-1',
      DocumentName: 'AWS-StartSSHSession',
      Parameters: { portNumber: ['2222'] },
    })
  })

  it('follows every page of instances', async () => {
    const found = await real.listEc2('us-east-1', keys)
    expect(found.map((i) => [i.instanceId, i.tags.Name, i.accountId])).toEqual([
      ['i-1', 'web', '111122223333'],
      ['i-2', 'web', '111122223333'],
    ])
  })

  it('lists the active accounts of an organization, page by page', async () => {
    expect(await real.listAccounts('us-east-1', keys)).toEqual([
      { accountId: '1', name: 'Core' },
      { accountId: '3', name: 'Data' },
    ])
  })

  it('signs the data channel request', async () => {
    const headers = await signChannelUrl(
      'wss://ssmmessages.us-east-1.amazonaws.com/v1/data-channel/s-1?role=publish_subscribe',
      'us-east-1',
      keys
    )
    expect(headers.authorization).toContain('/us-east-1/ssmmessages/aws4_request')
    expect(headers['x-amz-security-token']).toBe('session')
    expect(headers.host).toBeUndefined()
  })
})

describe('accounts in an organization', () => {
  const member = {
    kind: 'role' as const,
    name: 'Data',
    region: 'us-east-1',
    sourceProfile: 'work',
    roleArn: 'arn:aws:iam::999988887777:role/OrganizationAccountAccessRole',
  }

  it('reaches a member account through the profile that listed it', async () => {
    expect(await service.listOrganizationAccounts('work')).toEqual([
      { accountId: '999988887777', name: 'Data' },
    ])
    await service.saveProfile(member)
    expect((await service.credentials('Data', { interactive: true })).accessKeyId).toBe('FROM-ROLE')
    expect(api.assumeRole).toHaveBeenLastCalledWith(
      'us-east-1',
      expect.objectContaining({ accessKeyId: 'FROM-SSO' }),
      { roleArn: member.roleArn }
    )
  })

  it('shows the sign-in state of that profile', async () => {
    await service.saveProfile(member)
    sso.status.mockResolvedValue({ state: 'expired' })
    const summary = (await service.listProfiles()).find((profile) => profile.name === 'Data')
    expect(summary).toMatchObject({
      kind: 'role',
      state: 'expired',
      accountId: '999988887777',
      roleName: 'OrganizationAccountAccessRole',
    })
  })

  it('says so when the account is in no organization', async () => {
    api.listAccounts.mockRejectedValue(
      Object.assign(new Error('no'), { name: 'AWSOrganizationsNotInUseException' })
    )
    await expect(service.listOrganizationAccounts('work')).rejects.toThrow('not in an organization')
  })
})
