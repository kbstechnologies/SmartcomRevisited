import { describe, it, expect } from 'vitest'
import {
  singleSecretRef,
  MissingSecretError,
  isValidSecretName,
  maskSecretValues,
  referencedSecrets,
  resolveSecretRefs,
  secretRef,
} from './secret-refs'
import { interpolate } from './types'

describe('secret references', () => {
  it('finds each referenced entry once, in order', () => {
    expect(referencedSecrets('{{secret:B}} x {{ secret:A }} {{secret:B}}')).toEqual(['B', 'A'])
  })

  it('ignores plain globals and survives undefined', () => {
    expect(referencedSecrets('{{SITE}} {{secret}}')).toEqual([])
    expect(referencedSecrets(undefined as unknown as string)).toEqual([])
  })

  it('substitutes values', () => {
    expect(resolveSecretRefs('{{secret:SUDO}}', { SUDO: 'hunter2!' })).toBe('hunter2!')
  })

  it('treats $ in a secret literally', () => {
    expect(resolveSecretRefs('pw={{secret:X}}', { X: 'a$&b$1' })).toBe('pw=a$&b$1')
  })

  it('refuses rather than sending the reference text', () => {
    expect(() => resolveSecretRefs('{{secret:TYPO}}', {}, 'Button step')).toThrow(
      MissingSecretError
    )
    expect(() => resolveSecretRefs('{{secret:TYPO}}', {}, 'Button step')).toThrow(/TYPO/)
  })

  it('is not touched by global interpolation', () => {
    expect(interpolate('{{secret:SUDO}}', { SUDO: 'from-globals', secret: 'x' })).toBe(
      '{{secret:SUDO}}'
    )
  })

  it('validates names', () => {
    expect(isValidSecretName('SUDO_nkirk.core-1')).toBe(true)
    expect(isValidSecretName('1abc')).toBe(false)
    expect(isValidSecretName('a b')).toBe(false)
    expect(isValidSecretName('a}}')).toBe(false)
    expect(secretRef('X')).toBe('{{secret:X}}')
  })
})

describe('maskSecretValues', () => {
  it('replaces known values with their reference, longest first', () => {
    const values = { SHORT: 'pass', LONG: 'password1' }
    expect(maskSecretValues('sent password1 then pass', values)).toBe(
      'sent {{secret:LONG}} then {{secret:SHORT}}'
    )
  })

  it('leaves very short values alone', () => {
    expect(maskSecretValues('a b c', { A: 'a' })).toBe('a b c')
  })
})

describe('singleSecretRef', () => {
  it('returns the name when the text is exactly one reference', () => {
    expect(singleSecretRef('{{secret:CORE_ADMIN}}')).toBe('CORE_ADMIN')
    expect(singleSecretRef('  {{ secret:core.admin-2 }} ')).toBe('core.admin-2')
  })
  it('returns null for typed passwords, mixed text and several references', () => {
    expect(singleSecretRef('hunter2')).toBeNull()
    expect(singleSecretRef('x{{secret:A}}')).toBeNull()
    expect(singleSecretRef('{{secret:A}}{{secret:B}}')).toBeNull()
    expect(singleSecretRef('{{NAME}}')).toBeNull()
    expect(singleSecretRef('')).toBeNull()
    expect(singleSecretRef(null)).toBeNull()
    expect(singleSecretRef(undefined)).toBeNull()
  })
})
