import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'
import { Duplex } from 'stream'
import WebSocket from 'ws'
import {
  PayloadType,
  TERMINATE_SESSION_FLAG,
  decodeMessage,
  encodeMessage,
  newMessageId,
  type SsmMessage,
} from './ssm-protocol'

/**
 * One Session Manager port session as an ordinary byte stream.
 *
 * ssh2 takes any duplex stream as its socket, so handing it one of these is
 * all it takes for the terminal, SFTP, buttons and monitoring to work on an
 * instance with no open ports and no public address. AWS still decides whether
 * the session may start, and SSH still authenticates inside it.
 */

export interface SsmEndpoint {
  streamUrl: string
  tokenValue: string
}

export interface SsmChannelOptions extends SsmEndpoint {
  sessionId: string
  targetId: string
  /** SigV4 headers for the WebSocket request, made fresh for each attempt. */
  headers?: (url: string) => Promise<Record<string, string>>
  /** ResumeSession. Null means AWS has ended the session. */
  resume?: () => Promise<SsmEndpoint | null>
  /** TerminateSession, so nothing is left running in the account. */
  terminate?: () => Promise<void>
  /** KMS GenerateDataKey, when the account encrypts sessions with its own key. */
  generateDataKey?: (
    keyId: string,
    context: Record<string, string>
  ) => Promise<{ plaintext: Uint8Array; ciphertext: Uint8Array }>
  handshakeTimeoutMs?: number
}

/** The plugin release whose protocol this follows; agents gate features on it. */
const CLIENT_VERSION = '1.2.0.0'
const CHUNK = 1024
/** Unacknowledged messages allowed in flight. The agent buffers 10,000. */
const WINDOW = 1000
const RESEND_CHECK_MS = 100
const MAX_RETRANSMIT_MS = 1000
/** How long one message may go unacknowledged before the link counts as dead. */
const GIVE_UP_MS = 5 * 60_000
const PING_MS = 60_000
const RECONNECT_ATTEMPTS = 5
const NONCE = 12
const TAG = 16

interface Outstanding {
  sequence: number
  data: Buffer
  firstSent: number
  lastSent: number
  resent: boolean
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export class SsmChannel extends Duplex {
  private ws: WebSocket | null = null
  private readonly clientId = newMessageId()
  private endpoint: SsmEndpoint
  private nextSequence = 0
  private expected = 0
  private readonly early = new Map<number, SsmMessage>()
  private outstanding: Outstanding[] = []
  private blocked: Array<() => void> = []
  private rtt = 100
  private rttVariation = 0
  private retransmitAfter = 200
  private keys: { encrypt: Buffer; decrypt: Buffer } | null = null
  private ready = false
  private ended = false
  private reconnecting = false
  private timers: NodeJS.Timeout[] = []
  private onReady: (() => void) | null = null
  /** Messages are handled strictly in turn: the KMS step is asynchronous. */
  private inbound: Promise<void> = Promise.resolve()

  constructor(private readonly options: SsmChannelOptions) {
    super({ allowHalfOpen: false })
    this.endpoint = { streamUrl: options.streamUrl, tokenValue: options.tokenValue }
  }

  /** Opens the socket and resolves once the agent has finished its handshake. */
  async open(): Promise<this> {
    const seconds = Math.round((this.options.handshakeTimeoutMs ?? 30_000) / 1000)
    let timer: NodeJS.Timeout | undefined
    let onError: ((error: Error) => void) | undefined

    try {
      const handshake = new Promise<void>((resolve, reject) => {
        this.onReady = resolve
        onError = reject
        this.once('error', reject)
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `The SSM agent on ${this.options.targetId} did not complete its handshake within ${seconds}s. ` +
                  'Check the agent is running and up to date.'
              )
            ),
          this.options.handshakeTimeoutMs ?? 30_000
        )
      })
      // Observed here as well, so a failure while connecting is not unhandled.
      handshake.catch(() => undefined)

      await this.connect()
      this.timers.push(
        setInterval(() => this.resendOldest(), RESEND_CHECK_MS),
        setInterval(() => {
          if (this.ws?.readyState === WebSocket.OPEN) this.ws.ping()
        }, PING_MS)
      )
      await handshake
      return this
    } catch (error) {
      // The caller gets the rejection; without a listener the same error
      // emitted by destroy() would be uncaught.
      this.on('error', () => undefined)
      this.destroy()
      throw error
    } finally {
      clearTimeout(timer)
      if (onError) this.removeListener('error', onError)
    }
  }

  private async connect(): Promise<void> {
    const { streamUrl, tokenValue } = this.endpoint
    const headers = await this.options.headers?.(streamUrl)
    const ws = new WebSocket(streamUrl, { headers, handshakeTimeout: 15_000 })
    this.ws = ws

    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    if (this.destroyed) {
      ws.terminate()
      throw new Error('The session was closed while connecting')
    }

    ws.on('error', () => undefined) // always followed by 'close'
    ws.on('close', () => {
      if (this.ws === ws) void this.reconnect()
    })
    ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
      if (!isBinary) return
      const raw = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer)
      this.inbound = this.inbound
        .then(() => this.receive(raw))
        .catch((error) => {
          this.destroy(error instanceof Error ? error : new Error(String(error)))
        })
    })

    ws.send(
      JSON.stringify({
        MessageSchemaVersion: '1.0',
        RequestId: newMessageId(),
        TokenValue: tokenValue,
        ClientId: this.clientId,
        ClientVersion: CLIENT_VERSION,
      })
    )
  }

  /** A dropped socket is not a dropped session: AWS keeps it to be resumed. */
  private async reconnect(): Promise<void> {
    if (this.destroyed || this.ended || this.reconnecting) return
    if (!this.options.resume) {
      this.destroy(new Error('The Session Manager connection was lost'))
      return
    }

    this.reconnecting = true
    let failure = 'unknown error'
    try {
      for (let attempt = 0; attempt < RECONNECT_ATTEMPTS; attempt++) {
        await wait(Math.min(100 * 2 ** attempt, 5000))
        if (this.destroyed) return
        try {
          const next = await this.options.resume()
          if (!next) {
            this.destroy(new Error('AWS ended the Session Manager session'))
            return
          }
          this.endpoint = next
          await this.connect()
          // Anything unacknowledged may have been lost with the old socket.
          for (const item of this.outstanding) this.transmit(item)
          return
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error)
        }
      }
      this.destroy(new Error(`The Session Manager connection was lost: ${failure}`))
    } finally {
      this.reconnecting = false
    }
  }

  private async receive(raw: Buffer): Promise<void> {
    if (this.destroyed) return

    let message: SsmMessage
    try {
      message = decodeMessage(raw)
    } catch {
      return // Not acknowledged, so the agent sends it again.
    }

    if (message.messageType === 'acknowledge') {
      this.acknowledged(JSON.parse(message.payload.toString('utf8')))
      return
    }
    if (message.messageType === 'channel_closed') {
      const { Output } = JSON.parse(message.payload.toString('utf8')) as { Output?: string }
      this.ended = true
      if (!this.ready || Output) {
        this.destroy(new Error(Output || 'AWS closed the session before it was ready'))
      } else {
        this.push(null)
      }
      return
    }
    if (message.messageType !== 'output_stream_data') return

    // Repeats are acknowledged too: seeing one means our reply went missing.
    this.acknowledge(message)
    if (message.sequenceNumber < this.expected) return
    this.early.set(message.sequenceNumber, message)

    for (let next = this.early.get(this.expected); next; next = this.early.get(this.expected)) {
      this.early.delete(this.expected)
      this.expected++
      await this.handle(next)
      if (this.destroyed) return
    }
  }

  private async handle(message: SsmMessage): Promise<void> {
    switch (message.payloadType) {
      case PayloadType.HandshakeRequest:
        await this.answerHandshake(message.payload)
        return
      case PayloadType.EncChallengeRequest: {
        const { Challenge } = JSON.parse(message.payload.toString('utf8')) as { Challenge: string }
        const answer = this.encrypt(this.decrypt(Buffer.from(Challenge, 'base64')))
        this.sendMessage(
          PayloadType.EncChallengeResponse,
          Buffer.from(JSON.stringify({ Challenge: answer.toString('base64') }))
        )
        return
      }
      case PayloadType.HandshakeComplete:
        this.ready = true
        this.onReady?.()
        this.release()
        return
      case PayloadType.Output:
        // SSH's own channel windows bound how much can pile up here.
        this.push(this.decrypt(message.payload))
        return
      case PayloadType.Flag:
        if (message.payload.length >= 4 && message.payload.readUInt32BE(0) === 3) {
          this.destroy(
            new Error(
              `The agent on ${this.options.targetId} could not reach the SSH port. Check sshd is running there.`
            )
          )
        }
    }
  }

  private async answerHandshake(payload: Buffer): Promise<void> {
    const request = JSON.parse(payload.toString('utf8')) as {
      RequestedClientActions?: Array<{
        ActionType: string
        ActionParameters?: { KMSKeyId?: string; SessionType?: string }
      }>
    }
    const errors: string[] = []
    const processed: unknown[] = []

    for (const action of request.RequestedClientActions ?? []) {
      let result: unknown = null
      try {
        if (action.ActionType === 'KMSEncryption') {
          result = await this.startEncryption(action.ActionParameters?.KMSKeyId ?? '')
        } else if (action.ActionType === 'SessionType') {
          const type = action.ActionParameters?.SessionType
          if (type !== 'Port') throw new Error(`Unexpected session type ${type}`)
        } else {
          throw new Error(`Unsupported action ${action.ActionType}`)
        }
        processed.push({
          ActionType: action.ActionType,
          ActionStatus: 1,
          ActionResult: result,
          Error: '',
        })
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        errors.push(text)
        processed.push({
          ActionType: action.ActionType,
          ActionStatus: 2,
          ActionResult: null,
          Error: text,
        })
      }
    }

    this.sendMessage(
      PayloadType.HandshakeResponse,
      Buffer.from(
        JSON.stringify({
          ClientVersion: CLIENT_VERSION,
          ProcessedClientActions: processed,
          Errors: errors,
        })
      )
    )
    if (errors.length > 0) throw new Error(`Session Manager handshake failed: ${errors.join('; ')}`)
  }

  private async startEncryption(keyId: string) {
    if (!this.options.generateDataKey) {
      throw new Error('This account encrypts sessions with KMS, and no KMS access is available')
    }
    const { plaintext, ciphertext } = await this.options.generateDataKey(keyId, {
      'aws:ssm:SessionId': this.options.sessionId,
      'aws:ssm:TargetId': this.options.targetId,
    })
    if (plaintext.length !== 64) throw new Error('KMS returned a data key of the wrong size')

    // The agent encrypts with the first half and we encrypt with the second.
    const key = Buffer.from(plaintext)
    this.keys = { decrypt: key.subarray(0, 32), encrypt: key.subarray(32) }
    return { KMSCipherTextKey: Buffer.from(ciphertext).toString('base64') }
  }

  private encrypt(plain: Buffer): Buffer {
    if (!this.keys) return plain
    const nonce = randomBytes(NONCE)
    const cipher = createCipheriv('aes-256-gcm', this.keys.encrypt, nonce)
    return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
  }

  private decrypt(data: Buffer): Buffer {
    if (!this.keys) return data
    if (data.length < NONCE + TAG) throw new Error('Encrypted session data is truncated')
    const decipher = createDecipheriv('aes-256-gcm', this.keys.decrypt, data.subarray(0, NONCE))
    decipher.setAuthTag(data.subarray(data.length - TAG))
    return Buffer.concat([
      decipher.update(data.subarray(NONCE, data.length - TAG)),
      decipher.final(),
    ])
  }

  private sendMessage(payloadType: number, payload: Buffer) {
    const sequence = this.nextSequence++
    const now = Date.now()
    const item: Outstanding = {
      sequence,
      data: encodeMessage({
        messageType: 'input_stream_data',
        sequenceNumber: sequence,
        flags: 0,
        messageId: newMessageId(),
        payloadType,
        payload,
      }),
      firstSent: now,
      lastSent: now,
      resent: false,
    }
    this.outstanding.push(item)
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(item.data)
  }

  private transmit(item: Outstanding) {
    item.lastSent = Date.now()
    item.resent = true
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(item.data)
  }

  private resendOldest() {
    const oldest = this.outstanding[0]
    if (!oldest || this.reconnecting) return
    const now = Date.now()
    if (now - oldest.firstSent > GIVE_UP_MS) {
      this.destroy(new Error('The instance stopped responding'))
    } else if (now - oldest.lastSent > this.retransmitAfter) {
      this.transmit(oldest)
    }
  }

  private acknowledge(message: SsmMessage) {
    if (this.ws?.readyState !== WebSocket.OPEN) return
    this.ws.send(
      encodeMessage({
        messageType: 'acknowledge',
        sequenceNumber: 0,
        flags: 3,
        messageId: newMessageId(),
        payloadType: 0,
        payload: Buffer.from(
          JSON.stringify({
            AcknowledgedMessageType: message.messageType,
            AcknowledgedMessageId: message.messageId,
            AcknowledgedMessageSequenceNumber: message.sequenceNumber,
            IsSequentialMessage: true,
          })
        ),
      })
    )
  }

  private acknowledged(content: { AcknowledgedMessageSequenceNumber: number }) {
    const index = this.outstanding.findIndex(
      (item) => item.sequence === content.AcknowledgedMessageSequenceNumber
    )
    if (index === -1) return
    const [item] = this.outstanding.splice(index, 1)

    // A resent message's timing is ambiguous, so it does not count.
    if (!item.resent) {
      const sample = Date.now() - item.lastSent
      this.rttVariation = 0.75 * this.rttVariation + 0.25 * Math.abs(this.rtt - sample)
      this.rtt = 0.875 * this.rtt + 0.125 * sample
      this.retransmitAfter = Math.min(
        this.rtt + Math.max(10, 4 * this.rttVariation),
        MAX_RETRANSMIT_MS
      )
    }
    this.release()
  }

  private release() {
    while (this.ready && this.blocked.length > 0 && this.outstanding.length < WINDOW) {
      this.blocked.shift()!()
    }
  }

  override _read() {
    /* data is pushed as it arrives */
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    let offset = 0
    const send = () => {
      while (offset < chunk.length) {
        if (!this.ready || this.outstanding.length >= WINDOW) {
          this.blocked.push(send)
          return
        }
        const part = chunk.subarray(offset, offset + CHUNK)
        offset += part.length
        this.sendMessage(PayloadType.Output, this.encrypt(part))
      }
      done()
    }
    send()
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    this.timers.forEach(clearInterval)
    this.timers = []
    this.blocked = []

    const ws = this.ws
    this.ws = null
    if (ws?.readyState === WebSocket.OPEN) {
      if (this.ready && !this.ended) {
        const flag = Buffer.alloc(4)
        flag.writeUInt32BE(TERMINATE_SESSION_FLAG)
        ws.send(
          encodeMessage({
            messageType: 'input_stream_data',
            sequenceNumber: this.nextSequence++,
            flags: 0,
            messageId: newMessageId(),
            payloadType: PayloadType.Flag,
            payload: flag,
          })
        )
      }
      ws.close()
    } else {
      ws?.on('error', () => undefined)
      ws?.terminate()
    }

    // Best effort: AWS also expires idle sessions by itself.
    if (this.options.terminate) void this.options.terminate().catch(() => undefined)
    callback(error)
  }
}
