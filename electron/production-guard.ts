export interface GuardedServer {
  sessionId: string
  name: string
}

/**
 * Asks before anything is sent to a production terminal by something other
 * than a person typing in that terminal: buttons, scripts and broadcast.
 */
export class ProductionGuard {
  private readonly buttons = new Set<string>()
  private readonly broadcast = new Map<string, 'asking' | 'yes' | 'no'>()

  constructor(
    private readonly production: (sessionId: string) => GuardedServer | null,
    private readonly confirm: (question: {
      message: string
      detail: string
      action: string
    }) => Promise<boolean>
  ) {}

  /** Throws when declined. `again` marks a later part of a run already agreed to. */
  async before(sessionId: string, what: string, again = false): Promise<void> {
    const server = this.production(sessionId)
    if (!server) return
    const key = `${sessionId} ${what}`
    if (again && this.buttons.has(key)) return
    const agreed = await this.confirm({
      message: `Run ${what} on ${server.name}?`,
      detail: `${server.name} is a PRODUCTION server.`,
      action: 'Run',
    })
    if (!agreed) throw new Error(`Cancelled. ${server.name} is a production server.`)
    this.buttons.add(key)
  }

  /**
   * Which sessions typed text may go to now. Production ones are asked about
   * once each time broadcasting is turned on, and get nothing until then:
   * keys typed while the question is open are for whoever is answering it.
   */
  forBroadcast(sessionIds: string[]): string[] {
    const unasked: GuardedServer[] = []
    const allowed = sessionIds.filter((id) => {
      const server = this.production(id)
      if (!server) return true
      const answer = this.broadcast.get(id)
      if (!answer) unasked.push(server)
      return answer === 'yes'
    })
    if (unasked.length > 0) {
      for (const { sessionId } of unasked) this.broadcast.set(sessionId, 'asking')
      void this.confirm({
        message: 'Broadcast to production too?',
        detail: `${unasked.map((server) => server.name).join('\n')}\n\nWithout this, what you type goes to the other terminals only.`,
        action: 'Include production',
      }).then((agreed) => {
        for (const { sessionId } of unasked) this.broadcast.set(sessionId, agreed ? 'yes' : 'no')
      })
    }
    return allowed
  }

  broadcastChanged() {
    this.broadcast.clear()
  }
}
