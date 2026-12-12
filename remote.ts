// Another Argus server, asked over ssh: a server listens on its own machine only, and the operator's ssh reaches the
// machine. The request is made there, by curl, with that server's own token (`argus token` on that machine), so no
// token of another server is kept here.
import { spawn } from 'node:child_process'

/** Asks the other server for a path (a GET) and resolves to its JSON answer. Rejects when ssh or the server fails. */
export type RemoteGet = (path: string) => Promise<unknown>

const TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9][A-Za-z0-9._-]*)?$/
const URL = /^https?:\/\/[A-Za-z0-9.[\]:-]+$/
// What this module asks for: its own routes, with numbers and times in the query. Nothing a shell reads as its own.
const PATH = /^\/api\/memory\/[A-Za-z0-9/_?&=.:%-]*$/
const TIMEOUT_MS = 90_000

export interface Ran {
  code: number | null
  stdout: string
  stderr: string
}

/** Runs ssh with a script on its stdin. */
export type RunSsh = (args: string[], script: string) => Promise<Ran>

const runSsh: RunSsh = (args, script) =>
  new Promise((resolve, reject) => {
    const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    child.stdin.end(script)
  })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A server reached as `target` (user@host, or a host of the ssh config), listening there at `url`. */
export function sshRemote(target: string, url: string, run: RunSsh = runSsh): RemoteGet {
  if (!TARGET.test(target)) throw new Error(`"${target}" is not an ssh target (user@host)`)
  if (!URL.test(url)) throw new Error(`"${url}" is not a server address (http://host:port)`)
  return async (path) => {
    if (!PATH.test(path)) throw new Error(`the path ${path} is not one this module asks for`)
    // The status goes on a line of its own after the body.
    const script = `curl -sS --max-time 60 -w '\\n%{http_code}' -H "Authorization: Bearer $(argus token)" '${url}${path}'\n`
    const ran = await run(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', target, 'sh', '-s'], script)
    if (ran.code !== 0)
      throw new Error(`ssh ${target} failed (${String(ran.code)}): ${ran.stderr.trim().slice(0, 300) || 'no words'}`)
    const cut = ran.stdout.lastIndexOf('\n')
    const status = Number(ran.stdout.slice(cut + 1))
    let body: unknown
    try {
      body = JSON.parse(ran.stdout.slice(0, Math.max(cut, 0)))
    } catch {
      throw new Error(`the server at ${target} answered ${String(status)} and no JSON`)
    }
    if (status !== 200) {
      const said = isRecord(body) && typeof body.message === 'string' ? `: ${body.message.slice(0, 300)}` : ''
      throw new Error(`the server at ${target} answered ${String(status)}${said}`)
    }
    return body
  }
}
