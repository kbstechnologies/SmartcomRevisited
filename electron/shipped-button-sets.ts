import { existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { ButtonSetBundleSchema } from '../src/shared/types'
import type { ButtonSetBundle } from '../src/shared/types'

/**
 * The button library in `ButtonSets/` is advertised as shipping with the app,
 * but until this module nothing packaged it (it was not in electron-builder's
 * `files`/`extraResources`) and nothing imported it, so a new install opened
 * with an empty button panel.
 *
 * Packaging: `build.extraResources` copies `ButtonSets/*.buttons.json` to
 * `<resources>/ButtonSets`. In development the folder is read from the
 * project root.
 */

/** Setting key recording that the shipped library has been offered once. */
export const SHIPPED_SETS_SEEDED_KEY = 'shippedButtonSetsSeeded'

export function resolveShippedButtonSetsDir(options: {
  isPackaged: boolean
  resourcesPath: string
  appPath: string
}): string {
  return options.isPackaged
    ? join(options.resourcesPath, 'ButtonSets')
    : join(options.appPath, 'ButtonSets')
}

/** The slice of DatabaseManager the seeder needs, so it can be tested without SQLite. */
export interface SeedTarget {
  getSetting(key: never): unknown
  setSetting(key: never, value: unknown): void
  listMacroSets(): unknown[]
  importMacroSets(bundle: ButtonSetBundle): { sets: number; macros: number }
}

export interface SeedResult {
  seeded: boolean
  reason: 'already-seeded' | 'existing-sets' | 'no-bundles' | 'seeded'
  files: string[]
  sets: number
  macros: number
  errors: Array<{ file: string; error: string }>
}

/**
 * Imports every shipped bundle into an empty database, once.
 *
 * - Runs only when the database has no button sets, so an existing user's
 *   library is never duplicated (they can still import bundles by hand).
 * - Records `shippedButtonSetsSeeded` either way, so deleting the shipped sets
 *   later does not bring them back on the next start.
 * - A malformed bundle is skipped and reported; it does not stop the others.
 */
export function seedShippedButtonSets(db: SeedTarget, dir: string): SeedResult {
  const result: SeedResult = { seeded: false, reason: 'seeded', files: [], sets: 0, macros: 0, errors: [] }

  if (db.getSetting(SHIPPED_SETS_SEEDED_KEY as never)) {
    return { ...result, reason: 'already-seeded' }
  }

  if (db.listMacroSets().length > 0) {
    db.setSetting(SHIPPED_SETS_SEEDED_KEY as never, true)
    return { ...result, reason: 'existing-sets' }
  }

  const files = existsSync(dir)
    ? readdirSync(dir).filter((f) => f.endsWith('.buttons.json')).sort()
    : []
  if (files.length === 0) {
    // Don't record the flag: a later build that does ship the folder should still seed.
    return { ...result, reason: 'no-bundles' }
  }

  for (const file of files) {
    try {
      const bundle = ButtonSetBundleSchema.parse(JSON.parse(readFileSync(join(dir, file), 'utf8')))
      const imported = db.importMacroSets(bundle)
      result.files.push(file)
      result.sets += imported.sets
      result.macros += imported.macros
    } catch (error) {
      result.errors.push({ file, error: error instanceof Error ? error.message.split('\n')[0] : String(error) })
    }
  }

  db.setSetting(SHIPPED_SETS_SEEDED_KEY as never, true)
  return { ...result, seeded: result.files.length > 0 }
}
