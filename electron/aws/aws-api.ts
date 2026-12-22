import { SignatureV4 } from '@smithy/signature-v4'
import { Sha256 } from '@aws-crypto/sha256-js'

/**
 * Every call SmartCOM makes to AWS, in one place, so what it can ask for is
 * easy to review and tests can stand in for it. The SDKs load on first use:
 * an install that never touches AWS never pays for them.
 */

export interface AwsCredentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  expiration?: Date
}

export interface Ec2Record {
  instanceId: string
  state: string
  platform?: string
  privateIp?: string
  publicIp?: string
  instanceType?: string
  availabilityZone?: string
  vpcId?: string
  accountId?: string
  tags: Record<string, string>
}

export interface SsmRecord {
  instanceId: string
  online: boolean
  agentVersion?: string
  platform?: string
  name?: string
  ip?: string
}

export interface AwsApi {
  startSession(
    region: string,
    credentials: AwsCredentials,
    target: string,
    port: number
  ): Promise<{ sessionId: string; streamUrl: string; tokenValue: string }>
  resumeSession(
    region: string,
    credentials: AwsCredentials,
    sessionId: string
  ): Promise<{ streamUrl: string; tokenValue: string } | null>
  terminateSession(region: string, credentials: AwsCredentials, sessionId: string): Promise<void>
  generateDataKey(
    region: string,
    credentials: AwsCredentials,
    keyId: string,
    context: Record<string, string>
  ): Promise<{ plaintext: Uint8Array; ciphertext: Uint8Array }>
  listAccounts(
    region: string,
    credentials: AwsCredentials
  ): Promise<Array<{ accountId: string; name: string }>>
  listEc2(region: string, credentials: AwsCredentials): Promise<Ec2Record[]>
  listSsm(region: string, credentials: AwsCredentials): Promise<SsmRecord[]>
  roleCredentials(
    ssoRegion: string,
    accessToken: string,
    accountId: string,
    roleName: string
  ): Promise<AwsCredentials>
  listSsoRoles(
    ssoRegion: string,
    accessToken: string
  ): Promise<Array<{ accountId: string; accountName: string; roleName: string }>>
  assumeRole(
    region: string,
    credentials: AwsCredentials,
    input: { roleArn: string; externalId?: string; mfaSerial?: string; mfaCode?: string }
  ): Promise<AwsCredentials>
  sessionToken(
    region: string,
    credentials: AwsCredentials,
    mfaSerial: string,
    mfaCode: string
  ): Promise<AwsCredentials>
  callerIdentity(
    region: string,
    credentials: AwsCredentials
  ): Promise<{ accountId: string; arn: string }>
}

/** SigV4 headers for the data channel's WebSocket request. */
export async function signChannelUrl(
  url: string,
  region: string,
  credentials: AwsCredentials
): Promise<Record<string, string>> {
  const parsed = new URL(url)
  const signer = new SignatureV4({
    service: 'ssmmessages',
    region,
    credentials,
    sha256: Sha256,
  })
  const signed = await signer.sign({
    method: 'GET',
    protocol: 'https:',
    hostname: parsed.hostname,
    path: parsed.pathname,
    query: Object.fromEntries(parsed.searchParams),
    headers: { host: parsed.host },
  })
  // `ws` sets Host itself, from the same URL.
  const { host: _host, ...headers } = signed.headers
  return headers
}

const fromSts = (value?: {
  AccessKeyId?: string
  SecretAccessKey?: string
  SessionToken?: string
  Expiration?: Date
}): AwsCredentials => {
  if (!value?.AccessKeyId || !value.SecretAccessKey) {
    throw new Error('AWS returned no credentials')
  }
  return {
    accessKeyId: value.AccessKeyId,
    secretAccessKey: value.SecretAccessKey,
    sessionToken: value.SessionToken,
    expiration: value.Expiration,
  }
}

export interface AwsApiOptions {
  /** Points every service at one address. For tests. */
  endpoint?: string
}

export function createAwsApi(options: AwsApiOptions = {}): AwsApi {
  const config = (region: string, credentials: AwsCredentials) => ({
    region,
    credentials,
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
  })
  const ssm = async (region: string, credentials: AwsCredentials) => {
    const sdk = await import('@aws-sdk/client-ssm')
    return { sdk, client: new sdk.SSMClient(config(region, credentials)) }
  }
  const sts = async (region: string, credentials: AwsCredentials) => {
    const sdk = await import('@aws-sdk/client-sts')
    return { sdk, client: new sdk.STSClient(config(region, credentials)) }
  }
  const sso = async (region: string) => {
    const sdk = await import('@aws-sdk/client-sso')
    return {
      sdk,
      client: new sdk.SSOClient({
        region,
        ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      }),
    }
  }

  return {
    async startSession(region, credentials, target, port) {
      const { sdk, client } = await ssm(region, credentials)
      const out = await client.send(
        new sdk.StartSessionCommand({
          Target: target,
          DocumentName: 'AWS-StartSSHSession',
          Parameters: { portNumber: [String(port)] },
        })
      )
      if (!out.SessionId || !out.StreamUrl || !out.TokenValue) {
        throw new Error('AWS did not return a session')
      }
      return { sessionId: out.SessionId, streamUrl: out.StreamUrl, tokenValue: out.TokenValue }
    },

    async resumeSession(region, credentials, sessionId) {
      const { sdk, client } = await ssm(region, credentials)
      const out = await client.send(new sdk.ResumeSessionCommand({ SessionId: sessionId }))
      return out.TokenValue && out.StreamUrl
        ? { streamUrl: out.StreamUrl, tokenValue: out.TokenValue }
        : null
    },

    async terminateSession(region, credentials, sessionId) {
      const { sdk, client } = await ssm(region, credentials)
      await client.send(new sdk.TerminateSessionCommand({ SessionId: sessionId }))
    },

    async generateDataKey(region, credentials, keyId, context) {
      const sdk = await import('@aws-sdk/client-kms')
      const client = new sdk.KMSClient(config(region, credentials))
      const out = await client.send(
        new sdk.GenerateDataKeyCommand({
          KeyId: keyId,
          NumberOfBytes: 64,
          EncryptionContext: context,
        })
      )
      return { plaintext: out.Plaintext!, ciphertext: out.CiphertextBlob! }
    },

    async listEc2(region, credentials) {
      const sdk = await import('@aws-sdk/client-ec2')
      const client = new sdk.EC2Client(config(region, credentials))
      const found: Ec2Record[] = []
      for await (const page of sdk.paginateDescribeInstances({ client }, {})) {
        for (const reservation of page.Reservations ?? []) {
          for (const item of reservation.Instances ?? []) {
            found.push({
              instanceId: item.InstanceId!,
              state: item.State?.Name ?? 'unknown',
              platform: item.PlatformDetails,
              privateIp: item.PrivateIpAddress,
              publicIp: item.PublicIpAddress,
              instanceType: item.InstanceType,
              availabilityZone: item.Placement?.AvailabilityZone,
              vpcId: item.VpcId,
              accountId: reservation.OwnerId,
              tags: Object.fromEntries((item.Tags ?? []).map((tag) => [tag.Key!, tag.Value ?? ''])),
            })
          }
        }
      }
      return found
    },

    async listSsm(region, credentials) {
      const { sdk, client } = await ssm(region, credentials)
      const found: SsmRecord[] = []
      for await (const page of sdk.paginateDescribeInstanceInformation({ client }, {})) {
        for (const item of page.InstanceInformationList ?? []) {
          found.push({
            instanceId: item.InstanceId!,
            online: item.PingStatus === 'Online',
            agentVersion: item.AgentVersion,
            platform: [item.PlatformName, item.PlatformVersion].filter(Boolean).join(' '),
            name: item.Name || item.ComputerName,
            ip: item.IPAddress,
          })
        }
      }
      return found
    },

    async roleCredentials(ssoRegion, accessToken, accountId, roleName) {
      const { sdk, client } = await sso(ssoRegion)
      const { roleCredentials: value } = await client.send(
        new sdk.GetRoleCredentialsCommand({ accessToken, accountId, roleName })
      )
      return fromSts({
        AccessKeyId: value?.accessKeyId,
        SecretAccessKey: value?.secretAccessKey,
        SessionToken: value?.sessionToken,
        Expiration: value?.expiration ? new Date(value.expiration) : undefined,
      })
    },

    async listAccounts(region, credentials) {
      const sdk = await import('@aws-sdk/client-organizations')
      const client = new sdk.OrganizationsClient(config(region, credentials))
      const found: Array<{ accountId: string; name: string }> = []
      for await (const page of sdk.paginateListAccounts({ client }, {})) {
        for (const account of page.Accounts ?? []) {
          if (account.Status !== 'ACTIVE') continue
          found.push({ accountId: account.Id!, name: account.Name ?? account.Id! })
        }
      }
      return found
    },

    async listSsoRoles(ssoRegion, accessToken) {
      const { sdk, client } = await sso(ssoRegion)
      const found: Array<{ accountId: string; accountName: string; roleName: string }> = []
      for await (const page of sdk.paginateListAccounts({ client }, { accessToken })) {
        for (const account of page.accountList ?? []) {
          const roles = sdk.paginateListAccountRoles(
            { client },
            { accessToken, accountId: account.accountId! }
          )
          for await (const rolePage of roles) {
            for (const role of rolePage.roleList ?? []) {
              found.push({
                accountId: account.accountId!,
                accountName: account.accountName ?? account.accountId!,
                roleName: role.roleName!,
              })
            }
          }
        }
      }
      return found
    },

    async assumeRole(region, credentials, input) {
      const { sdk, client } = await sts(region, credentials)
      const out = await client.send(
        new sdk.AssumeRoleCommand({
          RoleArn: input.roleArn,
          RoleSessionName: 'smartcom-revisited',
          ExternalId: input.externalId,
          SerialNumber: input.mfaSerial,
          TokenCode: input.mfaCode,
        })
      )
      return fromSts(out.Credentials)
    },

    async sessionToken(region, credentials, mfaSerial, mfaCode) {
      const { sdk, client } = await sts(region, credentials)
      const out = await client.send(
        new sdk.GetSessionTokenCommand({ SerialNumber: mfaSerial, TokenCode: mfaCode })
      )
      return fromSts(out.Credentials)
    },

    async callerIdentity(region, credentials) {
      const { sdk, client } = await sts(region, credentials)
      const out = await client.send(new sdk.GetCallerIdentityCommand({}))
      return { accountId: out.Account ?? '', arn: out.Arn ?? '' }
    },
  }
}
