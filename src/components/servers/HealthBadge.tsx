import { clsx } from 'clsx'
import {
  CheckCircleIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  QuestionMarkCircleIcon,
  XCircleIcon,
} from '@heroicons/react/24/solid'
import type { ServerStatus } from '@shared/monitor'

export type Shown =
  | 'critical'
  | 'unreachable'
  | 'warning'
  | 'unknown'
  | 'stale'
  | 'ok'
  | 'waiting'
  | 'off'

/** One word for a server, worst news first when sorted by this order. */
export const ORDER: Shown[] = [
  'critical',
  'unreachable',
  'warning',
  'unknown',
  'stale',
  'waiting',
  'ok',
  'off',
]

export function shownState(status: ServerStatus | undefined): Shown {
  if (!status || (status.config.mode === 'off' && !status.sample)) return 'off'
  if (!status.sample) return 'waiting'
  if (status.config.mode === 'off') return 'off'
  if (status.stale) return 'stale'
  return status.sample.state
}

const LOOK = {
  critical: { label: 'Critical', color: 'text-red-400', Icon: XCircleIcon },
  unreachable: { label: 'Unreachable', color: 'text-red-400', Icon: XCircleIcon },
  warning: { label: 'Warning', color: 'text-amber-400', Icon: ExclamationTriangleIcon },
  unknown: { label: 'Cannot check', color: 'text-gray-400', Icon: QuestionMarkCircleIcon },
  stale: { label: 'Out of date', color: 'text-gray-400', Icon: ClockIcon },
  waiting: { label: 'Not checked yet', color: 'text-gray-400', Icon: ClockIcon },
  ok: { label: 'Healthy', color: 'text-green-400', Icon: CheckCircleIcon },
  off: { label: 'Not watched', color: 'text-gray-600', Icon: QuestionMarkCircleIcon },
} as const

export const stateLabel = (state: Shown): string => LOOK[state].label

/** Always an icon with a word, or a word for screen readers and on hover. */
export default function HealthBadge({ state, compact }: { state: Shown; compact?: boolean }) {
  const { label, color, Icon } = LOOK[state]
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs" title={label}>
      <Icon className={clsx('w-3.5 h-3.5 shrink-0', color)} />
      <span className={compact ? 'sr-only' : 'text-gray-200'}>{label}</span>
    </span>
  )
}
