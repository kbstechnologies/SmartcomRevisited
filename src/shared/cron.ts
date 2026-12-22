/** Five-field cron: minute, hour, day of month, month, day of week. Local time. */

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'weekday', min: 0, max: 7 },
] as const

const NAMES: Record<string, number> = Object.fromEntries([
  ...['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].map(
    (name, index) => [name, index + 1] as const
  ),
  ...['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((name, index) => [name, index] as const),
])

export interface Cron {
  sets: Array<Set<number>>
  /** With both days given, cron runs when either matches. */
  eitherDay: boolean
}

export function parseCron(expression: string): Cron {
  const parts = expression.trim().toLowerCase().split(/\s+/)
  if (parts.length !== 5) throw new Error('A schedule has five parts, such as "30 2 * * 1-5"')

  const sets = parts.map((part, index) => {
    const { name, min, max } = FIELDS[index]
    const values = new Set<number>()
    for (const piece of part.split(',')) {
      const match = /^(\*|[a-z]{3}|\d+)(?:-([a-z]{3}|\d+))?(?:\/(\d+))?$/.exec(piece)
      if (!match) throw new Error(`"${piece}" is not a valid ${name}`)
      const read = (text: string) => NAMES[text] ?? Number(text)
      const step = match[3] ? Number(match[3]) : 1
      const from = match[1] === '*' ? min : read(match[1])
      const to =
        match[1] === '*' ? max : match[2] ? read(match[2]) : match[3] ? max : from
      if (!(from >= min && to <= max && from <= to && step > 0)) {
        throw new Error(`"${piece}" is not a valid ${name}`)
      }
      for (let value = from; value <= to; value += step) values.add(index === 4 ? value % 7 : value)
    }
    return values
  })
  return { sets, eitherDay: parts[2] !== '*' && parts[4] !== '*' }
}

/** The first matching minute after a moment, or null when there is none in five years. */
export function nextCron(expression: string, after: Date): Date | null {
  const { sets, eitherDay } = parseCron(expression)
  const [minutes, hours, days, months, weekdays] = sets
  const at = new Date(after)
  at.setSeconds(0, 0)
  at.setMinutes(at.getMinutes() + 1)
  const limit = after.getTime() + 5 * 366 * 86_400_000

  while (at.getTime() < limit) {
    if (!months.has(at.getMonth() + 1)) {
      at.setMonth(at.getMonth() + 1, 1)
      at.setHours(0, 0)
      continue
    }
    const day = days.has(at.getDate())
    const weekday = weekdays.has(at.getDay())
    if (eitherDay ? !day && !weekday : !day || !weekday) {
      at.setDate(at.getDate() + 1)
      at.setHours(0, 0)
      continue
    }
    if (!hours.has(at.getHours())) {
      at.setHours(at.getHours() + 1, 0)
      continue
    }
    if (!minutes.has(at.getMinutes())) {
      at.setMinutes(at.getMinutes() + 1)
      continue
    }
    return at
  }
  return null
}
