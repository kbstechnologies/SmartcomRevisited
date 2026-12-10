import { mkdtempSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  resolveShippedButtonSetsDir,
  seedShippedButtonSets,
  SHIPPED_SETS_SEEDED_KEY,
  type SeedTarget,
} from './shipped-button-sets'

const REPO_SETS = join(__dirname, '..', 'ButtonSets')

function fakeDb(existingSets = 0) {
  const settings = new Map<string, unknown>()
  const imported: string[] = []
  const db: SeedTarget & { settings: Map<string, unknown>; imported: string[] } = {
    settings,
    imported,
    getSetting: (key) => settings.get(key as string) ?? null,
    setSetting: (key, value) => void settings.set(key as string, value),
    listMacroSets: () => new Array(existingSets + imported.length).fill({}),
    importMacroSets: (bundle) => {
      imported.push(...bundle.sets.map((s) => s.name))
      return { sets: bundle.sets.length, macros: bundle.macros.length }
    },
  }
  return db
}

describe('resolveShippedButtonSetsDir', () => {
  it('reads from resources when packaged (electron-builder extraResources)', () => {
    expect(resolveShippedButtonSetsDir({ isPackaged: true, resourcesPath: '/r', appPath: '/a' })).toBe(join('/r', 'ButtonSets'))
  })
  it('reads from the project root in development', () => {
    expect(resolveShippedButtonSetsDir({ isPackaged: false, resourcesPath: '/r', appPath: '/a' })).toBe(join('/a', 'ButtonSets'))
  })
})

describe('seedShippedButtonSets', () => {
  it('imports every shipped bundle into an empty database', () => {
    const db = fakeDb()
    const result = seedShippedButtonSets(db, REPO_SETS)
    const shipped = readdirSync(REPO_SETS).filter((f) => f.endsWith('.buttons.json'))
    expect(result.reason).toBe('seeded')
    expect(result.errors).toEqual([])
    expect(result.files).toHaveLength(shipped.length)
    expect(result.sets).toBeGreaterThan(0)
    expect(db.settings.get(SHIPPED_SETS_SEEDED_KEY)).toBe(true)
  })

  it('runs once: a second start does not import again', () => {
    const db = fakeDb()
    seedShippedButtonSets(db, REPO_SETS)
    const count = db.imported.length
    expect(seedShippedButtonSets(db, REPO_SETS).reason).toBe('already-seeded')
    expect(db.imported.length).toBe(count)
  })

  it('leaves an existing library alone', () => {
    const db = fakeDb(3)
    expect(seedShippedButtonSets(db, REPO_SETS).reason).toBe('existing-sets')
    expect(db.imported).toEqual([])
  })

  it('does not mark as seeded when the folder is missing', () => {
    const db = fakeDb()
    expect(seedShippedButtonSets(db, join(tmpdir(), 'no-such-dir-smartcom')).reason).toBe('no-bundles')
    expect(db.settings.has(SHIPPED_SETS_SEEDED_KEY)).toBe(false)
  })

  it('skips a malformed bundle without stopping the rest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'smartcom-sets-'))
    writeFileSync(join(dir, 'Bad.buttons.json'), '{"not":"a bundle"}')
    const first = readdirSync(REPO_SETS).filter((f) => f.endsWith('.buttons.json'))[0]
    writeFileSync(join(dir, first), require('node:fs').readFileSync(join(REPO_SETS, first)))
    const db = fakeDb()
    const result = seedShippedButtonSets(db, dir)
    expect(result.errors.map((e) => e.file)).toEqual(['Bad.buttons.json'])
    expect(result.files).toEqual([first])
  })
})
