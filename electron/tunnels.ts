import net from 'net'
import { randomUUID } from 'crypto'
import type { Client } from 'ssh2'
import type { Duplex } from 'stream'
import type { Tunnel, TunnelState } from '../src/shared/access'

/** A port on this computer that leads somewhere else. Never reachable from the network. */
export async function listenLocally(
  port: number,
  connect: (socket: net.Socket) => Promise<Duplex>,
  onChange: (connections: number, error?: string) => void = () => undefined
): Promise<{ port: number; close: () => void }> {
  const open = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    open.add(socket)
    onChange(open.size)
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      open.delete(socket)
      onChange(open.size)
    })
    connect(socket).then(
      (far) => {
        if (socket.destroyed) {
          far.destroy()
          return
        }
        far.on('error', () => socket.destroy())
        far.on('close', () => socket.destroy())
        socket.on('close', () => far.destroy())
        socket.pipe(far)
        far.pipe(socket)
      },
      (error: unknown) => {
        socket.destroy()
        onChange(open.size, error instanceof Error ? error.message : String(error))
      }
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) =>
      reject(
        error.code === 'EADDRINUSE'
          ? new Error(`Port ${port} on this computer is used by another program`)
          : error
      )
    )
    server.listen(port, '127.0.0.1', resolve)
  })
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => {
      server.close()
      for (const socket of open) socket.destroy()
    },
  }
}

export interface TunnelDeps {
  read: () => Array<Tunnel & { id: string }>
  write: (tunnels: Array<Tunnel & { id: string }>) => void
  withClient: <T>(profileId: string, work: (client: Client) => Promise<T>) => Promise<T>
  onChange: () => void
}

interface OpenTunnel {
  connections: number
  error?: string
  close: () => void
}

/** Saved port forwards through a server, opened and closed by hand. */
export class Tunnels {
  private readonly open = new Map<string, OpenTunnel>()

  constructor(private readonly deps: TunnelDeps) {}

  list = (): TunnelState[] =>
    this.deps.read().map((tunnel) => {
      const state = this.open.get(tunnel.id)
      return {
        ...tunnel,
        open: state !== undefined,
        connections: state?.connections ?? 0,
        error: state?.error,
      }
    })

  save(tunnel: Tunnel) {
    const id = tunnel.id ?? randomUUID()
    this.close(id)
    this.deps.write([...this.deps.read().filter((item) => item.id !== id), { ...tunnel, id }])
    this.deps.onChange()
  }

  delete(id: string) {
    this.close(id)
    this.deps.write(this.deps.read().filter((item) => item.id !== id))
    this.deps.onChange()
  }

  async start(id: string): Promise<void> {
    const tunnel = this.deps.read().find((item) => item.id === id)
    if (!tunnel) throw new Error('That tunnel no longer exists')
    if (this.open.has(id)) return

    // Holds the shared connection for as long as the tunnel is open.
    await new Promise<void>((ready, failed) => {
      this.deps
        .withClient(tunnel.profileId, async (client) => {
          const forward = () =>
            new Promise<Duplex>((resolve, reject) =>
              client.forwardOut(
                '127.0.0.1',
                0,
                tunnel.remoteHost,
                tunnel.remotePort,
                (error, stream) =>
                  error
                    ? reject(
                        new Error(
                          `The server could not reach ${tunnel.remoteHost}:${tunnel.remotePort}: ${error.message}`
                        )
                      )
                    : resolve(stream)
              )
            )
          const state: OpenTunnel = { connections: 0, close: () => undefined }
          const listener = await listenLocally(tunnel.localPort, forward, (count, error) => {
            state.connections = count
            if (error) state.error = error
            this.deps.onChange()
          })
          await new Promise<void>((done) => {
            state.close = () => {
              listener.close()
              this.open.delete(id)
              this.deps.onChange()
              done()
            }
            client.once('close', () => state.close())
            this.open.set(id, state)
            this.deps.onChange()
            ready()
          })
        })
        .catch(failed)
    })
  }

  close(id: string) {
    this.open.get(id)?.close()
  }

  closeAll() {
    for (const state of [...this.open.values()]) state.close()
  }

  /** The connection these went through was deleted. */
  forget(profileId: string) {
    for (const tunnel of this.deps.read()) {
      if (tunnel.profileId === profileId) this.delete(tunnel.id)
    }
  }
}
