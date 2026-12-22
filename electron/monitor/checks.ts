import http from 'http'
import https from 'https'
import net from 'net'
import type { Client } from 'ssh2'
import { judge, type CustomCheck, type Finding } from '../../src/shared/monitor'
import { execOn, shellQuote } from '../remote-exec'

const TIMEOUT_MS = 10_000
const MAX_BODY = 256 * 1024

type State = Finding['state']
type Outcome = { state: State; message: string }

/** Opens a port and closes it again. Returns the time it took. */
export function tryPort(host: string, port: number, timeoutMs = TIMEOUT_MS): Promise<number> {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const socket = net.connect({ host, port })
    const done = (error?: Error) => {
      socket.destroy()
      if (error) reject(error)
      else resolve(performance.now() - started)
    }
    socket.setTimeout(timeoutMs, () => done(new Error(`No answer in ${timeoutMs / 1000} s`)))
    socket.once('connect', () => done())
    socket.once('error', done)
  })
}

/** One request. Certificates are verified, as in a browser: a bad one is a finding. */
export function request(
  url: string,
  options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const library = url.startsWith('https:') ? https : http
    const outgoing = library.request(
      url,
      {
        method: options.method ?? 'GET',
        headers: { 'user-agent': 'SmartCOM', ...options.headers },
        timeout: TIMEOUT_MS,
      },
      (response) => {
        const parts: Buffer[] = []
        let size = 0
        const finish = () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(parts).toString('utf8'),
          })
        response.on('data', (chunk: Buffer) => {
          parts.push(chunk)
          size += chunk.length
          if (size > MAX_BODY) {
            finish()
            response.destroy()
          }
        })
        response.on('end', finish)
        response.on('error', reject)
      }
    )
    outgoing.on('timeout', () => outgoing.destroy(new Error(`No answer in ${TIMEOUT_MS / 1000} s`)))
    outgoing.on('error', reject)
    outgoing.end(options.body)
  })
}

const PORTS = { postgres: 5432, mysql: 3306, redis: 6379, mongodb: 27017, sqlserver: 1433 }

/** Asks a database whether it is ready, without signing in to it. */
function databaseCommand(check: Extract<CustomCheck, { kind: 'database' }>): string {
  const host = shellQuote(check.host)
  const port = check.port ?? PORTS[check.engine]
  const open = `(command -v nc >/dev/null && nc -z -w 5 ${host} ${port}) || timeout 5 bash -c ${shellQuote(`</dev/tcp/${check.host}/${port}`)}`
  const tools = {
    postgres: ['pg_isready', `pg_isready -h ${host} -p ${port}`],
    // An "access denied" answer still comes from a running server, and exits 0.
    mysql: ['mysqladmin', `mysqladmin --connect-timeout=5 -h ${host} -P ${port} ping`],
    // A server that wants a password says NOAUTH, which is an answer too.
    redis: ['redis-cli', `redis-cli -h ${host} -p ${port} ping | grep -E 'PONG|NOAUTH'`],
    mongodb: null,
    sqlserver: null,
  }[check.engine]
  if (!tools) return `if ${open}; then echo 'Port ${port} answers'; else exit 2; fi`
  return `if command -v ${tools[0]} >/dev/null; then ${tools[1]} || exit 2; elif ${open}; then echo 'Port ${port} answers'; else exit 2; fi`
}

const firstLine = (text: string): string => text.trim().split('\n')[0]?.slice(0, 200) ?? ''

async function perform(check: CustomCheck, client: Client | null): Promise<Outcome> {
  const remote = async (command: string) => {
    if (!client) throw new Error('This check needs a full connection to the server')
    const result = await execOn(client, command, { timeoutMs: TIMEOUT_MS + 5000, maxBytes: MAX_BODY })
    if (result.timedOut) throw new Error('No answer in time')
    return result
  }

  switch (check.kind) {
    case 'http': {
      let status: number
      let body: string
      if (check.from === 'server') {
        const result = await remote(
          `curl -sS -m 10 -w '\\n%{http_code}' -- ${shellQuote(check.url)}`
        )
        if (result.code !== 0) throw new Error(firstLine(result.stderr) || 'curl is not installed')
        const cut = result.stdout.lastIndexOf('\n')
        status = Number(result.stdout.slice(cut + 1))
        body = result.stdout.slice(0, cut)
      } else ({ status, body } = await request(check.url))

      const expected = check.expectStatus ? status === check.expectStatus : status < 400
      if (!expected) return { state: 'critical', message: `Answered ${status}` }
      if (check.contains && !body.includes(check.contains)) {
        return { state: 'critical', message: `Answered ${status} without the expected text` }
      }
      return { state: 'ok', message: `Answered ${status}` }
    }

    case 'tcp': {
      if (check.from === 'here') {
        const ms = await tryPort(check.host, check.port)
        return { state: 'ok', message: `Port ${check.port} answers in ${Math.round(ms)} ms` }
      }
      const target = shellQuote(`</dev/tcp/${check.host}/${check.port}`)
      const result = await remote(
        `(command -v nc >/dev/null && nc -z -w 5 ${shellQuote(check.host)} ${check.port}) || timeout 5 bash -c ${target}`
      )
      if (result.code !== 0) throw new Error(`Port ${check.port} does not answer`)
      return { state: 'ok', message: `Port ${check.port} answers` }
    }

    case 'service': {
      const result = await remote(
        `systemctl is-active -- ${shellQuote(check.unit)} || service ${shellQuote(check.unit)} status`
      )
      return result.code === 0
        ? { state: 'ok', message: `${check.unit} is running` }
        : { state: 'critical', message: `${check.unit} is ${firstLine(result.stdout) || 'stopped'}` }
    }

    case 'database':
    case 'command': {
      const result = await remote(
        check.kind === 'database' ? databaseCommand(check) : check.command
      )
      const state = result.code === 0 ? 'ok' : result.code === 1 ? 'warning' : 'critical'
      const said = firstLine(result.stdout) || firstLine(result.stderr)
      return { state, message: said || (state === 'ok' ? 'OK' : `Exit code ${result.code}`) }
    }

    case 'prometheus': {
      const url = new URL(check.url)
      url.pathname = `${url.pathname.replace(/\/$/, '')}/api/v1/query`
      url.searchParams.set('query', check.query)
      const { status, body } = await request(url.toString())
      const answer = JSON.parse(body) as {
        error?: string
        data?: { resultType: string; result: unknown }
      }
      if (status !== 200) throw new Error(answer.error ?? `Prometheus answered ${status}`)
      const result = answer.data?.result as Array<{ value?: [number, string] }> | [number, string]
      const values =
        answer.data?.resultType === 'scalar'
          ? [Number((result as [number, string])[1])]
          : (result as Array<{ value?: [number, string] }>).map((item) => Number(item.value?.[1]))
      if (values.length === 0) return { state: 'critical', message: 'The query returned nothing' }
      const value = Math.max(...values)
      if (Number.isNaN(value)) return { state: 'critical', message: 'The query returned no number' }
      return { state: judge(value, check.limit), message: `${Number(value.toFixed(2))}` }
    }
  }
}

/** Runs every check. One that breaks is itself a finding, never an exception. */
export function runChecks(checks: CustomCheck[], client: Client | null): Promise<Finding[]> {
  return Promise.all(
    checks.map(async (check) => {
      const key = `check:${check.id}`
      try {
        const { state, message } = await perform(check, client)
        return { key, state, message: `${check.name}: ${message}` }
      } catch (error) {
        const reason = error instanceof Error ? error.message || error.name : String(error)
        return { key, state: 'critical' as const, message: `${check.name}: ${reason}` }
      }
    })
  )
}
