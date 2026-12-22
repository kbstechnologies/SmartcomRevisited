import { beforeEach, expect, it } from 'vitest'
import type { AwsInstance } from '../../src/shared/aws'
import type { ConnectionGroup, Profile } from '../../src/shared/types'
import { environmentOf, importInstances, type AwsImportOptions } from './aws-import'

let profiles: Profile[]
let groups: ConnectionGroup[]
const store = {
  listProfiles: () => profiles,
  listConnectionGroups: () => groups,
  saveProfile: (profile: Profile) => {
    const saved = { ...profile, id: `p${profiles.length}` }
    profiles = [...profiles, saved]
    return saved
  },
  saveConnectionGroup: (group: ConnectionGroup) => {
    const saved = { ...group, id: `g${groups.length}` }
    groups = [...groups, saved]
    return saved
  },
}
const options: AwsImportOptions = {
  username: 'ec2-user',
  authMethod: 'agent',
  via: 'ssm',
  groupByRegion: true,
}
const instance = (change: Partial<AwsInstance>): AwsInstance => ({
  instanceId: 'i-0123456789abcde01',
  name: 'web',
  region: 'us-east-1',
  awsProfile: 'work',
  state: 'running',
  privateIp: '10.0.0.4',
  tags: {},
  ssmOnline: true,
  ...change,
})
beforeEach(() => {
  profiles = []
  groups = []
})

it('fills in what the tags say and groups by account and region', () => {
  const tags = { Customer: 'Acme', Env: 'prod', Role: 'web' }
  importInstances(
    [instance({ tags }), instance({ instanceId: 'i-0123456789abcde02', name: 'db', tags })],
    options,
    store
  )
  expect(profiles[0]).toMatchObject({
    host: '10.0.0.4',
    route: { kind: 'ssm', awsProfile: 'work', region: 'us-east-1', instanceId: 'i-0123456789abcde01' },
    details: { company: 'Acme', environment: 'production', role: 'web', provider: 'AWS' },
  })
  expect(groups.map(({ name, parentId }) => [name, parentId])).toEqual([
    ['work', undefined],
    ['us-east-1', 'g0'],
  ])
  expect(profiles.every((profile) => profile.groupId === 'g1')).toBe(true)
})

it('leaves saved servers alone and keeps names apart', () => {
  importInstances([instance({})], options, store)
  const result = importInstances([instance({}), instance({ instanceId: 'i-0123456789abcde02' })], options, store)
  expect(result).toEqual({ imported: 1, skipped: [{ name: 'web', reason: 'Already saved' }] })
  expect(profiles.map((profile) => profile.name)).toEqual(['web', 'web (i-0123456789abcde02)'])
})

it('needs an address only to connect directly', () => {
  const hidden = instance({ privateIp: undefined })
  expect(importInstances([hidden], { ...options, via: 'direct' }, store).imported).toBe(0)
  expect(importInstances([hidden], options, store).imported).toBe(1)
})

it('reads common words for environments, and does not guess at others', () => {
  expect(['PRD', 'uat', 'develop', 'qa', 'blue', undefined].map(environmentOf)).toEqual([
    'production',
    'staging',
    'development',
    'test',
    undefined,
    undefined,
  ])
})
