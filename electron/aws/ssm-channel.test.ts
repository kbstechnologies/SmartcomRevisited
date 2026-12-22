import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'
import type { AddressInfo } from 'net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { SsmChannel, type SsmChannelOptions } from './ssm-channel'
import { PayloadType, decodeMessage, encodeMessage, newMessageId } from './ssm-protocol'

/** Plays the part of AWS and the agent: handshake, acknowledgements, echo. */
class FakeAgent {
  server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  socket: WebSocket | null = null
  tokens: string[] = []
  received: Buffer[] = []
  flags: number[] = []
  handshakeResponse: any = null
  challengeAnswer: Buffer | null = null
  acks: number[] = []
  /** Input sequence numbers to ignore once, as if lost on the way. */
  drop = new Set<number>()
  actions: unknown[] = [{ ActionType: 'SessionType', ActionParameters: { SessionType: 'Port' } }]
  /** Shared key, agent's view: it encrypts with the first half. */
  key: Buffer | null = null
  challenge: Buffer | null = null
  answers = true
  private sequence = 0
  private seen = new Set<number>()

  constructor() {
    this.server.on('connection', (socket) => {
      this.socket = socket
      socket.on('message', (data, isBinary) => {
        if (!isBinary) {
          this.tokens.push(JSON.parse(data.toString()).TokenValue)
          if (this.sequence === 0 && this.answers) {
            this.json(PayloadType.HandshakeRequest, {
              AgentVersion: '3.3.0.0',
              RequestedClientActions: this.actions,
            })
          }
          return
        }
        this.input(data as Buffer)
      })
    })
  }

  get url() {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  private input(raw: Buffer) {
    const message = decodeMessage(raw)
    if (message.messageType === 'acknowledge') {
      this.acks.push(JSON.parse(message.payload.toString()).AcknowledgedMessageSequenceNumber)
      return
    }
    if (this.drop.delete(message.sequenceNumber)) return

    this.socket!.send(
      encodeMessage({
        messageType: 'acknowledge',
        sequenceNumber: 0,
        flags: 3,
        messageId: newMessageId(),
        payloadType: 0,
        payload: Buffer.from(
          JSON.stringify({ AcknowledgedMessageSequenceNumber: message.sequenceNumber })
        ),
      })
    )
    if (this.seen.has(message.sequenceNumber)) return
    this.seen.add(message.sequenceNumber)

    if (message.payloadType === PayloadType.HandshakeResponse) {
      this.handshakeResponse = JSON.parse(message.payload.toString())
      if (this.key) {
        this.challenge = randomBytes(32)
        this.json(PayloadType.EncChallengeRequest, {
          Challenge: this.encrypt(this.challenge).toString('base64'),
        })
      } else {
        this.json(PayloadType.HandshakeComplete, { CustomerMessage: '' })
      }
    } else if (message.payloadType === PayloadType.EncChallengeResponse) {
      const { Challenge } = JSON.parse(message.payload.toString())
      this.challengeAnswer = this.decrypt(Buffer.from(Challenge, 'base64'))
      this.json(PayloadType.HandshakeComplete, { CustomerMessage: '' })
    } else if (message.payloadType === PayloadType.Flag) {
      this.flags.push(message.payload.readUInt32BE(0))
    } else {
      this.received[message.sequenceNumber] = this.decrypt(message.payload)
    }
  }

  encrypt(plain: Buffer) {
    if (!this.key) return plain
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key.subarray(0, 32), nonce)
    return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
  }

  decrypt(data: Buffer) {
    if (!this.key) return data
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.key.subarray(32),
      data.subarray(0, 12)
    )
    decipher.setAuthTag(data.subarray(-16))
    return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()])
  }

  frame(payloadType: number, payload: Buffer, sequenceNumber = this.sequence++) {
    return encodeMessage({
      messageType: 'output_stream_data',
      sequenceNumber,
      flags: 0,
      messageId: newMessageId(),
      payloadType,
      payload,
    })
  }

  json(payloadType: number, value: unknown) {
    this.socket!.send(this.frame(payloadType, Buffer.from(JSON.stringify(value))))
  }

  output(text: string) {
    this.socket!.send(this.frame(PayloadType.Output, this.encrypt(Buffer.from(text))))
  }

  close(output: string) {
    this.socket!.send(
      encodeMessage({
        messageType: 'channel_closed',
        sequenceNumber: 0,
        flags: 0,
        messageId: newMessageId(),
        payloadType: 0,
        payload: Buffer.from(JSON.stringify({ Output: output })),
      })
    )
  }

  text() {
    return Buffer.concat(this.received.filter(Boolean)).toString()
  }
}

let agent: FakeAgent
let channel: SsmChannel | null

const open = (extra: Partial<SsmChannelOptions> = {}) => {
  channel = new SsmChannel({
    streamUrl: agent.url,
    tokenValue: 'token-1',
    sessionId: 'session-1',
    targetId: 'i-0123',
    handshakeTimeoutMs: 3000,
    ...extra,
  })
  return channel.open()
}

const collect = (stream: SsmChannel) => {
  const chunks: Buffer[] = []
  stream.on('data', (chunk: Buffer) => chunks.push(chunk))
  return () => Buffer.concat(chunks).toString()
}

beforeEach(async () => {
  channel = null
  agent = new FakeAgent()
  await new Promise((resolve) => agent.server.once('listening', resolve))
})

afterEach(async () => {
  channel?.on('error', () => undefined)
  channel?.destroy()
  agent.server.clients.forEach((client) => client.terminate())
  await new Promise((resolve) => agent.server.close(resolve))
})

describe('message format', () => {
  it('round-trips and lays the fields out where AWS expects them', () => {
    const id = '00112233-4455-6677-8899-aabbccddeeff'
    const raw = encodeMessage({
      messageType: 'input_stream_data',
      sequenceNumber: 7,
      flags: 3,
      messageId: id,
      payloadType: 1,
      payload: Buffer.from('hello'),
    })
    expect(raw.length).toBe(125)
    expect(raw.readUInt32BE(0)).toBe(116)
    expect(raw.toString('utf8', 4, 36)).toBe('input_stream_data'.padEnd(32))
    expect(raw.toString('hex', 64, 80)).toBe('8899aabbccddeeff0011223344556677')
    expect(decodeMessage(raw)).toMatchObject({ messageId: id, sequenceNumber: 7, flags: 3 })
  })

  it('rejects truncated and altered messages', () => {
    const raw = agent.frame(1, Buffer.from('hello'))
    expect(() => decodeMessage(raw.subarray(0, 50))).toThrow(/truncated/)
    raw[raw.length - 1] ^= 1
    expect(() => decodeMessage(raw)).toThrow(/integrity/)
  })
})

describe('SsmChannel', () => {
  it('completes the handshake and carries bytes both ways', async () => {
    const stream = await open()
    const read = collect(stream)
    expect(agent.tokens).toEqual(['token-1'])
    expect(agent.handshakeResponse.ProcessedClientActions[0].ActionStatus).toBe(1)

    // A lone newline must stay one: this is a byte stream, not a terminal.
    stream.write('\n')
    stream.write('x'.repeat(5000))
    agent.output('SSH-2.0-test\r\n')
    await vi.waitFor(() => expect(agent.text()).toBe('\n' + 'x'.repeat(5000)))
    await vi.waitFor(() => expect(read()).toBe('SSH-2.0-test\r\n'))
  })

  it('puts out-of-order messages back in order and ignores repeats', async () => {
    const stream = await open()
    const read = collect(stream)
    const [a, b, c] = ['a', 'b', 'c'].map((t) => agent.frame(PayloadType.Output, Buffer.from(t)))
    for (const frame of [c, a, a, b, c]) agent.socket!.send(frame)
    await vi.waitFor(() => expect(agent.acks.length).toBe(7))
    expect(read()).toBe('abc')
  })

  it('sends again what the agent never acknowledged', async () => {
    const stream = await open()
    agent.drop.add(1)
    stream.write('one')
    stream.write('two')
    await vi.waitFor(() => expect(agent.text()).toBe('onetwo'), 3000)
  })

  it('moves more than a full window without losing or reordering anything', async () => {
    const stream = await open()
    const body = randomBytes(3 * 1024 * 1024)
    stream.write(body)
    await vi.waitFor(
      () => expect(Buffer.concat(agent.received.filter(Boolean)).length).toBe(body.length),
      { timeout: 8000, interval: 50 }
    )
    expect(Buffer.concat(agent.received.filter(Boolean)).equals(body)).toBe(true)
  }, 10_000)

  it('resumes a dropped connection and loses nothing', async () => {
    const resume = vi.fn(async () => ({ streamUrl: agent.url, tokenValue: 'token-2' }))
    const stream = await open({ resume })
    const read = collect(stream)
    agent.socket!.terminate()
    await vi.waitFor(() => expect((stream as any).ws?.readyState).not.toBe(WebSocket.OPEN))
    stream.write('typed while down')
    await vi.waitFor(() => expect(agent.text()).toBe('typed while down'), 3000)
    expect(agent.tokens).toEqual(['token-1', 'token-2'])
    agent.output('still here')
    await vi.waitFor(() => expect(read()).toBe('still here'))
  })

  it('says so when AWS will not resume', async () => {
    const stream = await open({ resume: async () => null })
    const failed = new Promise<Error>((resolve) => stream.once('error', resolve))
    agent.socket!.terminate()
    expect((await failed).message).toContain('AWS ended')
  })

  it('encrypts with the account KMS key when asked to', async () => {
    agent.key = randomBytes(64)
    agent.actions.unshift({ ActionType: 'KMSEncryption', ActionParameters: { KMSKeyId: 'key-1' } })
    const generateDataKey = vi.fn(async () => ({
      plaintext: agent.key!,
      ciphertext: Buffer.from('wrapped'),
    }))
    const stream = await open({ generateDataKey })
    const read = collect(stream)
    expect(generateDataKey).toHaveBeenCalledWith('key-1', {
      'aws:ssm:SessionId': 'session-1',
      'aws:ssm:TargetId': 'i-0123',
    })
    expect(agent.challengeAnswer!.equals(agent.challenge!)).toBe(true)
    stream.write('secret')
    agent.output('reply')
    await vi.waitFor(() => expect(agent.text()).toBe('secret'))
    await vi.waitFor(() => expect(read()).toBe('reply'))
  })

  it('refuses to carry on unencrypted when KMS is required but unavailable', async () => {
    agent.actions.unshift({ ActionType: 'KMSEncryption', ActionParameters: { KMSKeyId: 'key-1' } })
    await expect(open()).rejects.toThrow(/KMS/)
  })

  it('reports why AWS closed the session, and an agent that never answers', async () => {
    const stream = await open()
    const failed = new Promise<Error>((resolve) => stream.once('error', resolve))
    agent.close('Your session was terminated by an administrator')
    expect((await failed).message).toContain('administrator')

    agent.answers = false
    ;(agent as any).sequence = 0
    await expect(open({ handshakeTimeoutMs: 200 })).rejects.toThrow(/handshake/)
  })

  it('ends the session in the account when it is closed', async () => {
    const terminate = vi.fn(async () => undefined)
    const stream = await open({ terminate })
    stream.destroy()
    await vi.waitFor(() => expect(agent.flags).toEqual([2]))
    expect(terminate).toHaveBeenCalledTimes(1)
  })
})
