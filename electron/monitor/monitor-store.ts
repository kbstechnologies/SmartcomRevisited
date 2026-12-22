import type Database from 'better-sqlite3'
import {
  MonitorConfigSchema,
  type Alert,
  type HealthSample,
  type HostFacts,
  type MonitorConfig,
} from '../../src/shared/monitor'

/**
 * Health history and inventory. Local to this computer and never synced: it
 * is what this machine saw, from where it stands.
 *
 * No foreign keys to `profiles`: saving a profile replaces its row, which
 * would delete everything below with it. `forget` is called on a real delete.
 */
export class MonitorStore {
  constructor(private readonly db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS monitor_servers (
        profile_id TEXT PRIMARY KEY,
        config_json TEXT,
        facts_json TEXT,
        last_connected_at TEXT,
        last_healthy_at TEXT
      );
      CREATE TABLE IF NOT EXISTS health_samples (
        profile_id TEXT NOT NULL,
        at TEXT NOT NULL,
        sample_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_health_samples ON health_samples (profile_id, at);
      CREATE TABLE IF NOT EXISTS alerts (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL,
        profile_name TEXT NOT NULL,
        key TEXT NOT NULL,
        severity TEXT NOT NULL,
        message TEXT NOT NULL,
        opened_at TEXT NOT NULL,
        resolved_at TEXT,
        acknowledged_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_alerts_open ON alerts (resolved_at, opened_at);
    `)
  }

  private set(profileId: string, column: string, value: string) {
    this.db
      .prepare(
        `INSERT INTO monitor_servers (profile_id, ${column}) VALUES (?, ?)
         ON CONFLICT (profile_id) DO UPDATE SET ${column} = excluded.${column}`
      )
      .run(profileId, value)
  }

  servers(): Map<
    string,
    {
      config: MonitorConfig
      facts?: HostFacts
      lastConnectedAt?: string
      lastHealthyAt?: string
    }
  > {
    const rows = this.db.prepare('SELECT * FROM monitor_servers').all() as Array<
      Record<string, string | null>
    >
    return new Map(
      rows.map((row) => {
        const config = MonitorConfigSchema.safeParse(JSON.parse(row.config_json ?? '{}'))
        return [
          row.profile_id!,
          {
            config: config.success ? config.data : MonitorConfigSchema.parse({}),
            facts: row.facts_json ? (JSON.parse(row.facts_json) as HostFacts) : undefined,
            lastConnectedAt: row.last_connected_at ?? undefined,
            lastHealthyAt: row.last_healthy_at ?? undefined,
          },
        ]
      })
    )
  }

  saveConfig = (id: string, config: MonitorConfig) =>
    this.set(id, 'config_json', JSON.stringify(config))
  saveFacts = (id: string, facts: HostFacts) => this.set(id, 'facts_json', JSON.stringify(facts))
  connected = (id: string, at: string) => this.set(id, 'last_connected_at', at)

  addSample(sample: HealthSample) {
    this.db
      .prepare('INSERT INTO health_samples (profile_id, at, sample_json) VALUES (?, ?, ?)')
      .run(sample.profileId, sample.at, JSON.stringify(sample))
    if (sample.state !== 'unreachable' && sample.state !== 'unknown') {
      this.set(sample.profileId, 'last_healthy_at', sample.at)
    }
  }

  latest(): Map<string, HealthSample> {
    const rows = this.db
      .prepare(
        // SQLite takes the bare column from the row holding the maximum.
        'SELECT profile_id, sample_json, MAX(at) FROM health_samples GROUP BY profile_id'
      )
      .all() as Array<{ profile_id: string; sample_json: string }>
    return new Map(rows.map((row) => [row.profile_id, JSON.parse(row.sample_json)]))
  }

  /** History since a moment, thinned to at most `points`, oldest first. */
  history(profileId: string, since: string, points = 300): HealthSample[] {
    const { total } = this.db
      .prepare('SELECT COUNT(*) AS total FROM health_samples WHERE profile_id = ? AND at >= ?')
      .get(profileId, since) as { total: number }
    const step = Math.max(1, Math.ceil(total / points))
    const rows = this.db
      .prepare(
        `SELECT sample_json FROM (
           SELECT sample_json, at, ROW_NUMBER() OVER (ORDER BY at DESC) AS n
             FROM health_samples WHERE profile_id = ? AND at >= ?
         ) WHERE (n - 1) % ? = 0 ORDER BY at`
      )
      .all(profileId, since, step) as Array<{ sample_json: string }>
    return rows.map((row) => JSON.parse(row.sample_json))
  }

  prune(before: string) {
    this.db.prepare('DELETE FROM health_samples WHERE at < ?').run(before)
    this.db
      .prepare('DELETE FROM alerts WHERE resolved_at IS NOT NULL AND resolved_at < ?')
      .run(before)
  }

  private static toAlert = (row: Record<string, string | null>): Alert => ({
    id: row.id!,
    profileId: row.profile_id!,
    profileName: row.profile_name!,
    key: row.key!,
    severity: row.severity as Alert['severity'],
    message: row.message!,
    openedAt: row.opened_at!,
    resolvedAt: row.resolved_at ?? undefined,
    acknowledgedAt: row.acknowledged_at ?? undefined,
  })

  /** Open alerts first, then recent ones that are over. */
  alerts(limit = 200): Alert[] {
    return (
      this.db
        .prepare('SELECT * FROM alerts ORDER BY resolved_at IS NOT NULL, opened_at DESC LIMIT ?')
        .all(limit) as Array<Record<string, string | null>>
    ).map(MonitorStore.toAlert)
  }

  saveAlert(alert: Alert) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO alerts
           (id, profile_id, profile_name, key, severity, message, opened_at, resolved_at, acknowledged_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        alert.id,
        alert.profileId,
        alert.profileName,
        alert.key,
        alert.severity,
        alert.message,
        alert.openedAt,
        alert.resolvedAt ?? null,
        alert.acknowledgedAt ?? null
      )
  }

  forget(profileId: string) {
    for (const table of ['monitor_servers', 'health_samples', 'alerts']) {
      this.db.prepare(`DELETE FROM ${table} WHERE profile_id = ?`).run(profileId)
    }
  }
}
