import { describe, expect, it } from 'vitest'
import { describeSchedule, nextRun, TaskSchema } from './automation'
import { nextCron, parseCron } from './cron'
import { redact } from './redact'

const at = (text: string) => new Date(text)
const next = (expression: string, after: string) => nextCron(expression, at(after))?.getTime()

describe('cron', () => {
  it('finds the next time', () => {
    expect(next('30 2 * * *', '2026-01-01T02:29:59')).toBe(at('2026-01-01T02:30:00').getTime())
    expect(next('30 2 * * *', '2026-01-01T02:30:00')).toBe(at('2026-01-02T02:30:00').getTime())
    expect(next('*/15 * * * *', '2026-01-01T10:46:00')).toBe(at('2026-01-01T11:00:00').getTime())
    expect(next('0 9 * * 1-5', '2026-01-02T10:00:00')).toBe(at('2026-01-05T09:00:00').getTime())
    expect(next('0 0 29 feb *', '2026-01-01T00:00:00')).toBe(at('2028-02-29T00:00:00').getTime())
    expect(next('0 0 * * 7', '2026-01-01T00:00:00')).toBe(at('2026-01-04T00:00:00').getTime())
  })
  it('takes either day when both are given', () => {
    expect(next('0 0 13 * 5', '2026-01-03T00:00:00')).toBe(at('2026-01-09T00:00:00').getTime())
    expect(next('0 0 13 * 5', '2026-01-09T00:00:00')).toBe(at('2026-01-13T00:00:00').getTime())
  })
  it('refuses nonsense, and knows what never comes', () => {
    for (const bad of ['', '* * * *', '60 * * * *', '* * 0 * *', '5-2 * * * *', '*/0 * * * *', 'x * * * *']) {
      expect(() => parseCron(bad), bad).toThrow()
    }
    expect(nextCron('0 0 31 2 *', new Date())).toBeNull()
  })
})

describe('schedules', () => {
  it('describes the usual ones in words', () => {
    const cron = (expression: string) => describeSchedule({ kind: 'cron', expression })
    expect(cron('30 2 * * *')).toBe('Every day at 02:30')
    expect(cron('0 9 * * 1-5')).toBe('Weekdays at 09:00')
    expect(cron('0 9 * * 1,3')).toBe('Mon, Wed at 09:00')
    expect(describeSchedule({ kind: 'interval', minutes: 120 })).toBe('Every 2 hours')
  })
  it('does not bunch up missed intervals', () => {
    const now = at('2026-01-01T10:00:00')
    const due = nextRun({ kind: 'interval', minutes: 5 }, now, at('2026-01-01T08:00:00'))
    expect(due?.getTime()).toBe(now.getTime())
  })
})

describe('tasks', () => {
  const task = { name: 'T', action: { kind: 'commands', steps: [{ command: 'true' }] } }
  it('refuses to schedule something that asks for a secret', () => {
    const variables = [{ name: 'TOKEN', secret: true }]
    expect(TaskSchema.safeParse({ ...task, variables }).success).toBe(true)
    expect(
      TaskSchema.safeParse({ ...task, variables, schedule: { kind: 'interval', minutes: 5 } }).success
    ).toBe(false)
  })
  it('refuses variables that would change how the shell works', () => {
    for (const name of ['PATH', 'LD_PRELOAD', 'BASH_ENV', 'a b', 'x;y']) {
      expect(TaskSchema.safeParse({ ...task, variables: [{ name }] }).success, name).toBe(false)
    }
  })
})

describe('redact', () => {
  it.each([
    ['mysql -u root -phunter2 db', 'hunter2'],
    ['export DB_PASSWORD=hunter2', 'hunter2'],
    ['tool --password hunter2 --x', 'hunter2'],
    ['{"api_key": "hunter2"}', 'hunter2'],
    ['curl -H "Authorization: Bearer hunter2" x', 'hunter2'],
    ['postgres://app:hunter2@db/x', 'hunter2'],
    ['sshpass -p hunter2 ssh x', 'hunter2'],
    ['AWS AKIAABCDEFGHIJKLMNOP end', 'AKIAABCDEFGHIJKLMNOP'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nhunter2\n-----END OPENSSH PRIVATE KEY-----', 'hunter2'],
  ])('hides the secret in %s', (text, secret) => {
    expect(redact(text)).not.toContain(secret)
  })
  it('hides known values anywhere and leaves ordinary text alone', () => {
    expect(redact('it said s3cr3t!', ['s3cr3t!'])).toBe('it said [hidden]')
    const plain = 'systemctl restart nginx && tail -n 20 /var/log/nginx/error.log; ls -p /tmp; password authentication failed'
    expect(redact(plain)).toBe(plain)
  })
})
