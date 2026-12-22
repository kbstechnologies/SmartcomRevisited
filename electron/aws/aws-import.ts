import type { AwsInstance } from '../../src/shared/aws'
import {
  ENVIRONMENTS,
  ProfileSchema,
  type ConnectionGroup,
  type Environment,
  type Profile,
} from '../../src/shared/types'

export interface AwsImportOptions {
  username: string
  authMethod: Profile['authMethod']
  keyId?: string
  keyPath?: string
  /** Through Session Manager, or straight to the address. */
  via: 'ssm' | 'direct'
  /** Makes a group per AWS profile and region inside this one's place. */
  groupByRegion: boolean
  groupId?: string
}

const ENVIRONMENT_WORDS: Array<[RegExp, Environment]> = [
  [/^(prod|prd|live)/i, 'production'],
  [/^(stag|stg|uat|preprod|pre-prod)/i, 'staging'],
  [/^dev/i, 'development'],
  [/^(test|qa)/i, 'test'],
]

const tag = (instance: AwsInstance, ...names: string[]): string | undefined => {
  for (const [key, value] of Object.entries(instance.tags)) {
    if (value && names.includes(key.toLowerCase().replace(/[^a-z]/g, ''))) return value
  }
  return undefined
}

export function environmentOf(value: string | undefined): Environment | undefined {
  if (!value) return undefined
  const exact = ENVIRONMENTS.find((name) => name === value.toLowerCase())
  return exact ?? ENVIRONMENT_WORDS.find(([pattern]) => pattern.test(value))?.[1]
}

/** Adds the chosen instances as connections, leaving ones already saved alone. */
export function importInstances(
  instances: AwsInstance[],
  options: AwsImportOptions,
  store: {
    listProfiles: () => Profile[]
    listConnectionGroups: () => ConnectionGroup[]
    saveProfile: (profile: Profile) => Profile
    saveConnectionGroup: (group: ConnectionGroup) => ConnectionGroup
  }
): { imported: number; skipped: Array<{ name: string; reason: string }> } {
  const skipped: Array<{ name: string; reason: string }> = []
  let imported = 0

  const group = (name: string, parentId?: string): string => {
    const found = store
      .listConnectionGroups()
      .find((item) => item.name === name && (item.parentId ?? undefined) === parentId)
    return (found ?? store.saveConnectionGroup({ name, parentId, sortOrder: 0 })).id!
  }

  const existing = store.listProfiles()
  const known = new Set(existing.map((profile) => profile.details.instanceId).filter(Boolean))
  const names = new Set(existing.map((profile) => profile.name))

  for (const instance of instances) {
    if (known.has(instance.instanceId)) {
      skipped.push({ name: instance.name, reason: 'Already saved' })
      continue
    }
    const address = instance.privateIp ?? instance.publicIp
    if (options.via === 'direct' && !address) {
      skipped.push({ name: instance.name, reason: 'It has no address to connect to' })
      continue
    }

    const name = names.has(instance.name)
      ? `${instance.name} (${instance.instanceId})`
      : instance.name
    names.add(name)
    known.add(instance.instanceId)

    store.saveProfile(
      ProfileSchema.parse({
        name,
        host: address ?? instance.instanceId,
        username: options.username,
        authMethod: options.authMethod,
        keyId: options.keyId,
        keyPath: options.keyId ? undefined : options.keyPath,
        groupId: options.groupByRegion
          ? group(instance.region, group(instance.awsProfile, options.groupId))
          : options.groupId,
        route:
          options.via === 'ssm'
            ? {
                kind: 'ssm',
                awsProfile: instance.awsProfile,
                region: instance.region,
                instanceId: instance.instanceId,
              }
            : undefined,
        details: {
          company: tag(instance, 'company', 'customer', 'client'),
          environment: environmentOf(tag(instance, 'environment', 'env', 'stage')),
          role: tag(instance, 'role', 'service', 'application', 'app'),
          region: instance.region,
          location: instance.availabilityZone,
          provider: 'AWS',
          instanceId: instance.instanceId,
        },
      })
    )
    imported++
  }
  return { imported, skipped }
}
