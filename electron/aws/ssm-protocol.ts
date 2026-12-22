import { createHash, randomBytes } from 'crypto'

/**
 * Session Manager's binary message format, following AWS's open-source
 * session-manager-plugin (Apache-2.0). Big-endian throughout:
 *
 *   header length 4 | type 32 | schema 4 | created 8 | sequence 8 | flags 8 |
 *   message id 16 | SHA-256 of payload 32 | payload type 4 | payload length 4 |
 *   payload
 */

export const PayloadType = {
  Output: 1,
  Error: 2,
  Size: 3,
  Parameter: 4,
  HandshakeRequest: 5,
  HandshakeResponse: 6,
  HandshakeComplete: 7,
  EncChallengeRequest: 8,
  EncChallengeResponse: 9,
  Flag: 10,
  StdErr: 11,
  ExitCode: 12,
} as const

export const TERMINATE_SESSION_FLAG = 2

export interface SsmMessage {
  messageType: string
  sequenceNumber: number
  flags: number
  messageId: string
  payloadType: number
  payload: Buffer
}

/** Offset of the payload length field, which is also the header length value. */
const HEADER_LENGTH = 116

export function newMessageId(): string {
  const bytes = randomBytes(16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return bytesToUuid(bytes)
}

function bytesToUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-')
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest()

export function encodeMessage(message: SsmMessage): Buffer {
  const out = Buffer.alloc(HEADER_LENGTH + 4 + message.payload.length)
  const id = Buffer.from(message.messageId.replace(/-/g, ''), 'hex')

  out.writeUInt32BE(HEADER_LENGTH, 0)
  out.fill(0x20, 4, 36)
  out.write(message.messageType, 4, 32, 'utf8')
  out.writeUInt32BE(1, 36)
  out.writeBigUInt64BE(BigInt(Date.now()), 40)
  out.writeBigInt64BE(BigInt(message.sequenceNumber), 48)
  out.writeBigUInt64BE(BigInt(message.flags), 56)
  // The two halves of the id travel swapped, least significant first.
  id.copy(out, 64, 8, 16)
  id.copy(out, 72, 0, 8)
  sha256(message.payload).copy(out, 80)
  out.writeUInt32BE(message.payloadType, 112)
  out.writeUInt32BE(message.payload.length, HEADER_LENGTH)
  message.payload.copy(out, HEADER_LENGTH + 4)
  return out
}

/** Throws on anything truncated or whose payload does not match its digest. */
export function decodeMessage(raw: Buffer): SsmMessage {
  if (raw.length < HEADER_LENGTH + 4) throw new Error('Session Manager message is truncated')

  const headerLength = raw.readUInt32BE(0)
  if (headerLength < HEADER_LENGTH || headerLength + 4 > raw.length) {
    throw new Error('Session Manager message has an invalid header length')
  }

  const payload = raw.subarray(headerLength + 4)
  if (raw.readUInt32BE(HEADER_LENGTH) !== 0 && !sha256(payload).equals(raw.subarray(80, 112))) {
    throw new Error('Session Manager message failed its integrity check')
  }

  return {
    // eslint-disable-next-line no-control-regex -- the field is NUL or space padded
    messageType: raw.toString('utf8', 4, 36).replace(/\u0000/g, '').trim(),
    sequenceNumber: Number(raw.readBigInt64BE(48)),
    flags: Number(raw.readBigUInt64BE(56)),
    messageId: bytesToUuid(Buffer.concat([raw.subarray(72, 80), raw.subarray(64, 72)])),
    payloadType: raw.readUInt32BE(112),
    payload,
  }
}
