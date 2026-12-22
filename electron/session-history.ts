import type Database from 'better-sqlite3'
import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import type { PastSession } from '../src/shared/session-history'

const KEPT = 5000
/** Contents are searched in the newest logs, and at most this much of each. */
const LOGS_SEARCHED = 300
const MAX_LOG_BYTES = 8 * 1024 * 1024

/** Every terminal that was opened: to what, when, how it ended, and its log. */
export class SessionHistory {
  /** Rows for sessions open now, by session id. */
  private readonly open = new Map<string, string>()

  constructor(private readonly db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_history (
        id TEXT PRIMARY KEY,
        profile_id TEXT,
        name TEXT NOT NULL,
        address TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        error TEXT,
        log_path TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_session_history ON session_history (started_at);
    `)
    db.prepare(
      `DELETE FROM session_history WHERE id NOT IN
         (SELECT id FROM session_history ORDER BY started_at DESC LIMIT ?)`
    ).run(KEPT)
    // The app closed under these; when they ended is not known.
    db.prepare(
      `UPDATE session_history SET ended_at = started_at, error = 'SmartCOM closed'
        WHERE ended_at IS NULL`
    ).run()
  }

  started(sessionId: string, about: { profileId?: string; name: string; address: string }) {
    if (this.open.has(sessionId)) return // Reconnected: still the same terminal.
    const id = randomUUID()
    this.open.set(sessionId, id)
    this.db
      .prepare(
        'INSERT INTO session_history (id, profile_id, name, address, started_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(id, about.profileId ?? null, about.name, about.address, new Date().toISOString())
  }

  logged(sessionId: string, path: string) {
    const id = this.open.get(sessionId)
    if (id) this.db.prepare('UPDATE session_history SET log_path = ? WHERE id = ?').run(path, id)
  }

  ended(sessionId: string, error?: string) {
    const id = this.open.get(sessionId)
    if (!id) return
    this.open.delete(sessionId)
    this.db
      .prepare('UPDATE session_history SET ended_at = ?, error = ? WHERE id = ?')
      .run(new Date().toISOString(), error ?? null, id)
  }

  async search(query: string, inLogs: boolean): Promise<PastSession[]> {
    const rows = this.db
      .prepare('SELECT * FROM session_history ORDER BY started_at DESC')
      .all() as Array<Record<string, string | null>>
    const all = rows.map(
      (row): PastSession => ({
        id: row.id!,
        profileId: row.profile_id ?? undefined,
        name: row.name!,
        address: row.address!,
        startedAt: row.started_at!,
        endedAt: row.ended_at ?? undefined,
        error: row.error ?? undefined,
        logPath: row.log_path ?? undefined,
      })
    )
    const needle = query.trim().toLowerCase()
    if (!needle) return all.slice(0, 300)
    if (!inLogs) {
      return all
        .filter((item) =>
          `${item.name} ${item.address} ${new Date(item.startedAt).toLocaleString()}`
            .toLowerCase()
            .includes(needle)
        )
        .slice(0, 300)
    }

    const found: PastSession[] = []
    for (const item of all.filter((entry) => entry.logPath).slice(0, LOGS_SEARCHED)) {
      const match = await findInFile(item.logPath!, needle)
      if (match !== null) found.push({ ...item, match })
    }
    return found
  }
}

async function findInFile(path: string, needle: string): Promise<string | null> {
  try {
    const file = await fs.open(path, 'r')
    try {
      const { size } = await file.stat()
      const buffer = Buffer.alloc(Math.min(size, MAX_LOG_BYTES))
      await file.read(buffer, 0, buffer.length, Math.max(0, size - MAX_LOG_BYTES))
      const text = buffer.toString('utf8')
      const at = text.toLowerCase().indexOf(needle)
      if (at < 0) return null
      const from = text.lastIndexOf('\n', at) + 1
      const to = text.indexOf('\n', at)
      return text.slice(from, to < 0 ? undefined : to).trim().slice(0, 300)
    } finally {
      await file.close()
    }
  } catch {
    return null // Moved or deleted since.
  }
}
