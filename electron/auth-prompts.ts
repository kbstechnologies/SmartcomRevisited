import { randomUUID } from 'crypto'
import type { AuthQuestion } from './ssh-manager'

export interface PendingAuthQuestion extends AuthQuestion {
  requestId: string
}

/** Unanswered this long, a question counts as cancelled. */
const PATIENCE_MS = 5 * 60_000

/**
 * Sign-in questions on their way to the person and back: MFA codes, Duo.
 *
 * One at a time. Two servers asking for a code together would otherwise put
 * one dialog over the other, and the code typed would go to the wrong one.
 */
export class AuthPrompts {
  private queue: Promise<unknown> = Promise.resolve()
  private current: { requestId: string; settle: (answers: string[] | null) => void } | null = null
  private showing: PendingAuthQuestion | null = null

  constructor(private readonly show: (question: PendingAuthQuestion | null) => void) {}

  ask = (question: AuthQuestion): Promise<string[] | null> => {
    const turn = this.queue.then(
      () =>
        new Promise<string[] | null>((resolve) => {
          const requestId = randomUUID()
          const timer = setTimeout(() => settle(null), PATIENCE_MS)
          const settle = (answers: string[] | null) => {
            clearTimeout(timer)
            this.current = null
            this.showing = null
            this.show(null)
            resolve(answers)
          }
          this.current = { requestId, settle }
          this.showing = { ...question, requestId }
          this.show(this.showing)
        })
    )
    this.queue = turn
    return turn
  }

  /** What a window that has just loaded should be showing. */
  pending(): PendingAuthQuestion | null {
    return this.showing
  }

  answer(requestId: string, answers: string[] | null): boolean {
    if (this.current?.requestId !== requestId) return false
    this.current.settle(answers)
    return true
  }
}
