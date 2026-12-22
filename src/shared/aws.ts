import { z } from 'zod'

/** AWS shapes shared by the main process and the windows. Never a credential. */

const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/
export const AwsRegionSchema = z.string().trim().regex(REGION, 'Use a region such as us-east-1')

/**
 * An AWS identity SmartCOM manages itself, as opposed to one read from
 * `~/.aws`. Access keys go to the OS keychain; only the key id's owner, the
 * profile, is described here.
 */
export const AwsManagedProfileSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('sso'),
    name: z.string().trim().min(1).max(128),
    startUrl: z.string().trim().url().startsWith('https://', 'The start URL must use https'),
    ssoRegion: AwsRegionSchema,
    accountId: z.string().trim().regex(/^\d{12}$/, 'An account id is 12 digits'),
    roleName: z.string().trim().min(1).max(64),
    region: AwsRegionSchema,
  }),
  z.object({
    kind: z.literal('keys'),
    name: z.string().trim().min(1).max(128),
    region: AwsRegionSchema,
    /** Assumed after signing in with the keys, when set. */
    roleArn: z.string().trim().startsWith('arn:').optional(),
    /** Asked for a code when the role or account requires MFA. */
    mfaSerial: z.string().trim().min(9).optional(),
  }),
  /** A role in another account, reached from another profile. */
  z.object({
    kind: z.literal('role'),
    name: z.string().trim().min(1).max(128),
    region: AwsRegionSchema,
    sourceProfile: z.string().trim().min(1),
    roleArn: z.string().trim().startsWith('arn:'),
  }),
])
export type AwsManagedProfile = z.infer<typeof AwsManagedProfileSchema>

export type AwsAuthState =
  /** Usable now. */
  | 'valid'
  /** Signed in before; the session has run out. */
  | 'expired'
  /** Never signed in, or no credentials to use. */
  | 'missing'

export interface AwsProfileSummary {
  name: string
  /** `smartcom` profiles can be edited here; `file` ones belong to `~/.aws`. */
  source: 'smartcom' | 'file'
  kind: 'sso' | 'keys' | 'role' | 'process' | 'other'
  region?: string
  accountId?: string
  roleName?: string
  startUrl?: string
  state: AwsAuthState
  /** ISO time the sign-in or temporary credentials run out, when known. */
  expiresAt?: string
}

export interface AwsInstance {
  instanceId: string
  name: string
  region: string
  awsProfile: string
  accountId?: string
  state: string
  platform?: string
  privateIp?: string
  publicIp?: string
  instanceType?: string
  availabilityZone?: string
  vpcId?: string
  tags: Record<string, string>
  /** Whether Session Manager can reach it right now. */
  ssmOnline: boolean
  agentVersion?: string
}

/** Shown while the browser is open, so the code can be compared. */
export interface AwsSignInPrompt {
  startUrl: string
  userCode: string
  verificationUrl: string
  expiresAt: string
}
