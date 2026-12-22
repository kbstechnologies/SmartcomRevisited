import type { Client } from 'ssh2'
import type { Duplex } from 'stream'
import type { Profile, Route } from '../src/shared/types'
import { hostIdentity } from './host-keys'

/**
 * Turns a connection's route into the stream ssh2 should speak over.
 *
 * Direct connections need none. A jump host lends a forwarded channel, and
 * Session Manager lends its data channel. Either way the SSH session to the
 * final host is end to end: nothing in between sees its password or traffic.
 */

export interface RouteDeps {
  getProfile: (id: string) => Profile | null
  /** Connects and authenticates one hop, host key checked. */
  dial: (hop: Profile, via: { sock?: Duplex; hostId?: string }) => Promise<Client>
  openSsm: (route: Extract<Route, { kind: 'ssm' }>, port: number) => Promise<Duplex>
}

export interface OpenRoute {
  /** Absent for a direct connection. */
  sock?: Duplex
  /** Who is at the far end, for the host key check. */
  hostId: string
  /** Closes everything opened along the way. Safe to call twice. */
  close: () => void
}

function forward(client: Client, host: string, port: number, through: string): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    client.forwardOut('127.0.0.1', 0, host, port, (error, stream) => {
      if (error) {
        reject(
          new Error(
            `Jump host "${through}" could not reach ${host}:${port}: ${error.message}. ` +
              'Check it can reach that address and allows TCP forwarding.'
          )
        )
        return
      }
      // When the far end goes away the jump host only reports end-of-file, and
      // waits for us to close. Without this a lost server looks connected.
      stream.once('end', () => stream.destroy())
      resolve(stream)
    })
  })
}

export async function openRoute(
  profile: Profile,
  deps: RouteDeps,
  /** Connections already being opened, to catch one that leads to itself. */
  trail: string[] = []
): Promise<OpenRoute> {
  const route = profile.route ?? { kind: 'direct' }

  switch (route.kind) {
    case 'direct':
      return { hostId: hostIdentity(profile.host, profile.port), close: () => undefined }

    case 'unsupported':
      throw new Error(
        `"${profile.name}" uses a connection route this version does not understand. Edit the connection and choose its route again.`
      )

    case 'ssm': {
      const sock = await deps.openSsm(route, profile.port)
      const suffix = profile.port === 22 ? '' : `:${profile.port}`
      return {
        sock,
        hostId: `aws:${route.region}:${route.instanceId}${suffix}`,
        close: () => void sock.destroy(),
      }
    }

    case 'jump': {
      const closers: Array<() => void> = []
      const close = () => {
        while (closers.length > 0) closers.pop()!()
      }
      const seen = [...trail, profile.id ?? '']

      try {
        let via: { client: Client; name: string; hostId: string } | null = null
        const reach = async (host: string, port: number) => ({
          sock: await forward(via!.client, host, port, via!.name),
          // The same private address behind two bastions is two machines.
          hostId: `${hostIdentity(host, port)} via ${via!.hostId}`,
        })

        for (const id of route.hops) {
          const hop = deps.getProfile(id)
          if (!hop) {
            throw new Error(
              `A jump host used by "${profile.name}" no longer exists. Edit the connection and choose another.`
            )
          }
          if (hop.transport !== 'ssh') {
            throw new Error(`"${hop.name}" is not an SSH connection, so it cannot be a jump host`)
          }
          if (seen.includes(id)) {
            throw new Error(`"${profile.name}" goes through "${hop.name}", which leads back to itself`)
          }
          seen.push(id)

          let entry: { sock?: Duplex; hostId: string }
          if (via) {
            entry = await reach(hop.host, hop.port)
          } else {
            // Only the first hop is reached by its own route; the list says
            // how to get to the rest.
            const own = await openRoute(hop, deps, seen)
            closers.push(own.close)
            entry = own
          }

          let client: Client
          try {
            client = await deps.dial(hop, entry)
          } catch (error) {
            // The cause says whether trying again could help.
            throw Object.assign(
              new Error(
                `Jump host "${hop.name}": ${error instanceof Error ? error.message : error}`
              ),
              { cause: error }
            )
          }
          closers.push(() => client.end())
          via = { client, name: hop.name, hostId: entry.hostId }
        }

        return { ...(await reach(profile.host, profile.port)), close }
      } catch (error) {
        close()
        throw error
      }
    }
  }
}
