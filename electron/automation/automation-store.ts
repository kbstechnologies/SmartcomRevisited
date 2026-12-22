import type Database from 'better-sqlite3'
import { TaskSchema, type SavedTask, type TaskRun } from '../../src/shared/automation'

/** Tasks and what their runs did. Local to this computer: a synced schedule would run twice. */
export class AutomationStore {
  constructor(private readonly db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS automation_tasks (
        id TEXT PRIMARY KEY,
        task_json TEXT NOT NULL,
        next_run_at TEXT
      );
      CREATE TABLE IF NOT EXISTS automation_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT,
        started_at TEXT NOT NULL,
        run_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_automation_runs ON automation_runs (task_id, started_at);
    `)
  }

  tasks(): Array<{ task: SavedTask; nextRunAt?: string }> {
    const rows = this.db.prepare('SELECT * FROM automation_tasks').all() as Array<{
      id: string
      task_json: string
      next_run_at: string | null
    }>
    return rows.flatMap((row) => {
      const parsed = TaskSchema.safeParse(JSON.parse(row.task_json))
      // One from a newer version is left alone rather than run half-understood.
      if (!parsed.success) return []
      return [{ task: { ...parsed.data, id: row.id }, nextRunAt: row.next_run_at ?? undefined }]
    })
  }

  saveTask(task: SavedTask, nextRunAt?: string) {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO automation_tasks (id, task_json, next_run_at) VALUES (?, ?, ?)'
      )
      .run(task.id, JSON.stringify(task), nextRunAt ?? null)
  }

  setNextRun(id: string, nextRunAt?: string) {
    this.db
      .prepare('UPDATE automation_tasks SET next_run_at = ? WHERE id = ?')
      .run(nextRunAt ?? null, id)
  }

  deleteTask = (id: string) =>
    void this.db.prepare('DELETE FROM automation_tasks WHERE id = ?').run(id)

  saveRun(run: TaskRun) {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO automation_runs (id, task_id, started_at, run_json) VALUES (?, ?, ?, ?)'
      )
      .run(run.id, run.taskId ?? null, run.startedAt, JSON.stringify(run))
  }

  runs(limit = 200, taskId?: string): TaskRun[] {
    const rows = (
      taskId
        ? this.db
            .prepare(
              'SELECT run_json FROM automation_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT ?'
            )
            .all(taskId, limit)
        : this.db
            .prepare('SELECT run_json FROM automation_runs ORDER BY started_at DESC LIMIT ?')
            .all(limit)
    ) as Array<{ run_json: string }>
    return rows.map((row) => JSON.parse(row.run_json))
  }

  run(id: string): TaskRun | null {
    const row = this.db.prepare('SELECT run_json FROM automation_runs WHERE id = ?').get(id) as
      | { run_json: string }
      | undefined
    return row ? JSON.parse(row.run_json) : null
  }

  /** Keeps the newest thousand. */
  prune() {
    this.db
      .prepare(
        `DELETE FROM automation_runs WHERE id NOT IN
           (SELECT id FROM automation_runs ORDER BY started_at DESC LIMIT 1000)`
      )
      .run()
  }
}
