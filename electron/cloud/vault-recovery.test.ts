import { describe, it, expect, beforeEach } from 'vitest'
import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto'
import { VaultService } from './vault-service'
import { escrowMasterKey } from './vault-crypto'

/**
 * Vault passphrase recovery (1.8.3): the master key is escrowed to the
 * server's RSA key at creation; an emailed code AND an authenticator code get
 * it back; the desktop re-wraps it under a new passphrase and every secret is
 * still readable. The fake server below plays the PHP side's part (OAEP/SHA-1
 * decrypt, two-code check).
 */

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})

const OLD = 'correct horse battery staple'
const NEW = 'a brand new vault passphrase'

describe('escrowMasterKey', () => {
  it('round-trips through the private key with OAEP padding', () => {
    const master = Buffer.alloc(32, 7)
    const blob = escrowMasterKey(master, publicKey)
    const back = privateDecrypt(
      { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
      Buffer.from(blob, 'base64')
    )
    expect(back.equals(master)).toBe(true)
    expect(blob).not.toContain(master.toString('base64'))
  })
})

describe('VaultService recovery', () => {
  let key: any
  let items: any[]
  let escrow: any
  let mfaEnabled: boolean
  let sent: Array<{ method: string; path: string; body: any }>

  const build = () =>
    new VaultService({
      request: async (method, path, raw) => {
        const body = raw as any
        sent.push({ method, path, body })
        if (path === '/api/v1/vault/key') {
          if (method === 'PUT') {
            key = body.key
            return { stored: true } as any
          }
          return key ? ({ key } as any) : null
        }
        if (path === '/api/v1/vault/items') return { items } as any
        if (path.startsWith('/api/v1/vault/items/') && method === 'PUT') {
          const id = decodeURIComponent(path.split('/').pop()!)
          items = items.filter((i) => i.id !== id)
          items.push({ id, label: body.label, envelope: body.envelope, deletedAt: null })
          return { ok: true } as any
        }
        if (path === '/api/v1/vault/recovery') {
          return { available: true, escrowed: escrow?.keyId === 'k1', mfaEnabled } as any
        }
        if (path === '/api/v1/vault/recovery/key') {
          return { available: true, keyId: 'k1', publicKey } as any
        }
        if (path === '/api/v1/vault/recovery/escrow') {
          escrow = body.escrow
          return { stored: true } as any
        }
        if (path === '/api/v1/vault/recovery/start') return { sent: true } as any
        if (path === '/api/v1/vault/recovery/complete') {
          if (body.emailCode !== '12345678' || body.totp !== '654321') {
            throw new Error('The email code or the authenticator code is not right.')
          }
          const master = privateDecrypt(
            { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
            Buffer.from(escrow.ciphertext, 'base64')
          )
          return { masterKey: master.toString('base64') } as any
        }
        return null
      },
    })

  beforeEach(() => {
    key = null
    items = []
    escrow = null
    mfaEnabled = true
    sent = []
  })

  it('escrows the master key when the vault is created', async () => {
    await build().create(OLD)
    expect(escrow?.keyId).toBe('k1')
    expect(typeof escrow?.ciphertext).toBe('string')
  })

  it('both codes recover the vault under a new passphrase, and old secrets still read', async () => {
    const first = build()
    await first.create(OLD)
    await first.put('pw_X', 'X', 'the-secret')

    const second = build()
    await second.startRecovery()
    await second.completeRecovery('12345678', '654321', NEW)
    expect(second.read('pw_X')).toBe('the-secret')

    // The old passphrase no longer opens it; the new one does.
    await expect(build().unlock(OLD)).rejects.toThrow()
    const third = build()
    await third.unlock(NEW)
    expect(third.read('pw_X')).toBe('the-secret')
  })

  it('wrong codes leave the vault locked and the passphrase unchanged', async () => {
    await build().create(OLD)
    const before = JSON.stringify(key)
    const svc = build()
    await expect(svc.completeRecovery('00000000', '654321', NEW)).rejects.toThrow()
    expect(svc.isUnlocked()).toBe(false)
    expect(JSON.stringify(key)).toBe(before)
  })

  it('gives an older vault its recovery copy the first time it is unlocked', async () => {
    await build().create(OLD)
    escrow = null
    await build().unlock(OLD)
    expect(escrow?.keyId).toBe('k1')
  })
})
