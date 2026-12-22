import { mkdtempSync, rmSync } from 'fs'
import net, { type AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from 'ssh2'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

vi.mock('../keychain', () => ({ keytar: { getPassword: vi.fn(async () => null) } }))

import { HostKeyStore, type HostKeyPrompt } from '../host-keys'
import { SSHManager } from '../ssh-manager'
import { SsmChannel } from './ssm-channel'
import { PayloadType, decodeMessage, encodeMessage, newMessageId } from './ssm-protocol'

/**
 * Real SSH through the Session Manager channel, against the container in
 * ../../test-server. The stand-in agent below does what the real one does for
 * AWS-StartSSHSession: joins the data channel to the local SSH port. AWS itself
 * is the only part not exercised. Skipped when the container is not running.
 */
const HOST = process.env.SMARTCOM_TEST_HOST ?? '127.0.0.1'
const PORT = Number(process.env.SMARTCOM_TEST_PORT ?? 2222)
const FORCED = process.env.SMARTCOM_SSH_TESTS === '1'
const HOST_ID = 'aws:us-east-1:i-0123'

const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
server.on('connection', (socket) => {
  let sequence = 0
  let expected = 0
  let tcp: net.Socket | null = null
  const send = (messageType: string, payloadType: number, payload: Buffer, number = 0) =>
    socket.send(
      encodeMessage({
        messageType,
        sequenceNumber: number,
        flags: 0,
        messageId: newMessageId(),
        payloadType,
        payload,
      })
    )
  const output = (type: number, payload: Buffer) =>
    send('output_stream_data', type, payload, sequence++)

  socket.on('close', () => tcp?.destroy())
  socket.on('message', (data, isBinary) => {
    if (!isBinary) {
      output(
        PayloadType.HandshakeRequest,
        Buffer.from(
          JSON.stringify({
            RequestedClientActions: [
              { ActionType: 'SessionType', ActionParameters: { SessionType: 'Port' } },
            ],
          })
        )
      )
      return
    }
    const message = decodeMessage(data as Buffer)
    if (message.messageType !== 'input_stream_data') return
    send(
      'acknowledge',
      0,
      Buffer.from(JSON.stringify({ AcknowledgedMessageSequenceNumber: message.sequenceNumber }))
    )
    if (message.sequenceNumber !== expected) return
    expected++
    if (message.payloadType === PayloadType.HandshakeResponse) {
      tcp = net.connect(PORT, HOST)
      tcp.on('error', () => socket.close())
      tcp.on('data', (chunk) => {
        for (let i = 0; i < chunk.length; i += 1024) {
          output(PayloadType.Output, chunk.subarray(i, i + 1024))
        }
      })
      tcp.on('connect', () => output(PayloadType.HandshakeComplete, Buffer.from('{}')))
    } else if (message.payloadType === PayloadType.Output) {
      tcp?.write(message.payload)
    }
  })
})

const directory = mkdtempSync(join(tmpdir(), 'smartcom-ssm-'))
let stores = 0
let reachable = false
const clients: Client[] = []

const connect = async (store: HostKeyStore, prompt?: HostKeyPrompt): Promise<Client> => {
  const sock = await new SsmChannel({
    streamUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    tokenValue: 'token',
    sessionId: 'session-1',
    targetId: 'i-0123',
  }).open()
  sock.on('error', () => undefined)

  const manager = new SSHManager(directory)
  manager.setHostKeys(store, prompt)
  const client = new Client()
  clients.push(client)
  return new Promise((resolve, reject) => {
    client.on('ready', () => resolve(client))
    client.on('error', (error) => reject(new Error(manager.connectError(client, error))))
    manager.connectVerified(
      client,
      { sock, username: 'testuser', password: 'testpass' },
      { hostId: HOST_ID, timeoutMs: 15_000 }
    )
  })
}
const newStore = () => new HostKeyStore(join(directory, `keys-${stores++}.json`))

describe('SSH through Session Manager', () => {
  beforeAll(async () => {
    reachable = await new Promise<boolean>((resolve) => {
      const probe = net.connect(PORT, HOST)
      probe.setTimeout(2000, () => resolve(false))
      probe.once('error', () => resolve(false))
      probe.once('connect', () => {
        probe.destroy()
        resolve(true)
      })
    })
  })
  afterEach(() => clients.splice(0).forEach((client) => client.end()))
  afterAll(() => {
    server.clients.forEach((client) => client.terminate())
    server.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const requireServer = (ctx: { skip: () => void }) => {
    if (!reachable && !FORCED) ctx.skip()
  }

  it('logs in, runs a command and copies a file there and back intact', async (ctx) => {
    requireServer(ctx)
    const store = newStore()
    const client = await connect(store, async () => true)
    expect(store.list().map((key) => key.hostId)).toEqual([HOST_ID])

    const who = await new Promise<string>((resolve, reject) =>
      client.exec('whoami', (error, stream) => {
        if (error) return reject(error)
        let out = ''
        stream.on('data', (chunk: Buffer) => (out += chunk))
        stream.on('close', () => resolve(out.trim()))
      })
    )
    expect(who).toBe('testuser')

    const body = Buffer.alloc(1024 * 1024, 'smartcom ')
    const back = await new Promise<Buffer>((resolve, reject) =>
      client.sftp((error, sftp) => {
        if (error) return reject(error)
        sftp.writeFile('/tmp/smartcom-ssm.bin', body, (writeError) => {
          if (writeError) return reject(writeError)
          sftp.readFile('/tmp/smartcom-ssm.bin', (readError, data) =>
            readError ? reject(readError) : resolve(data)
          )
        })
      })
    )
    expect(back.equals(body)).toBe(true)
  }, 30_000)

  it('refuses before sending the password when the host is unknown', async (ctx) => {
    requireServer(ctx)
    await expect(connect(newStore())).rejects.toThrow(/has not been connected to before/)
    await expect(connect(newStore(), async () => false)).rejects.toThrow(/not accepted/)
  }, 30_000)
})
