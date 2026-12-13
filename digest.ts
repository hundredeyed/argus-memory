// The digester: on a timer it finds the journal sessions with entries not digested yet and starts one agent in the
// module's role (an agent of the operator's subscription, through the agents module; the role is named dreaming,
// after what a sleeping mind does with its day) that goes through them all, a stretch at a time. The agent reads the stretch and writes the notes itself, through this module's routes; here
// only the bookkeeping is done: which stretch, how far each session has got, how a run ended.

/** A journal session, as much of it as the digester reads. */
export interface JournalSession {
  session: string
  project: string | null
  updatedAt: string
}

/** A journal entry, as much of it as the digester reads. */
export interface JournalEntry {
  id: number
  kind: 'prompt' | 'response'
  at: string
  content: string
}

export interface DigestState {
  session: string
  cursor: number
  seen: string | null
  summary: string
  attempts: number
  error: string | null
}

export interface DigestRun {
  id: number
  state: 'running' | 'done' | 'failed'
  summary: string | null
}

export interface DigestWorker {
  id: string
  prompt(text: string, options?: { timeoutMs?: number }): Promise<{ stopReason: string; text: string }>
  end(): Promise<void>
}

export interface DigestDeps {
  sessions(): Promise<JournalSession[]>
  /** A session's entries with an id above `after`, the oldest first. */
  entriesAfter(session: string, after: number): Promise<JournalEntry[]>
  /** The ids of the agents the server started itself: their conversations are not digested. */
  serviceAgents(): Promise<Set<string>>
  /** Starts the pass's agent. */
  start(): Promise<DigestWorker>
  states(): Promise<Map<string, DigestState>>
  putState(state: DigestState): Promise<void>
  addRun(run: {
    session: string
    project: string | null
    fromEntry: number
    toEntry: number
    entries: number
    agent: string
  }): Promise<DigestRun>
  getRun(id: number): Promise<DigestRun | null>
  failRun(id: number, error: string): Promise<void>
  runsSince(since: string): Promise<number>
  log: {
    info(fields: Record<string, unknown>, message: string): void
    warn(fields: Record<string, unknown>, message: string): void
  }
  now?: () => number
}

export interface DigestOptions {
  // A session is left alone until its last entry is this old: a conversation is digested once it has paused.
  quietMs: number
  // The most characters of entries in one stretch.
  chunkChars: number
  // An entry longer than this is cut in the middle.
  entryChars: number
  // The most stretches given to agents an hour: what keeps the digester from spending the subscription.
  runsPerHour: number
  // The most stretches one agent is given in a pass before a new one takes over: a guard for its context, set
  // above what a pass gives it.
  runsPerAgent: number
  // After this many failed runs in a row a session is left alone until it has new entries (or is asked for by name).
  maxAttempts: number
  turnTimeoutMs: number
}

const HOUR_MS = 3_600_000

/** Cuts a long text in the middle, saying how much was left out. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text
  const half = Math.floor((max - 60) / 2)
  return `${text.slice(0, half)}\n[... ${String(text.length - 2 * half)} characters left out ...]\n${text.slice(-half)}`
}

/** The first entries that fit in `chunkChars` (one at least), each cut to `entryChars`. */
export function stretch(entries: JournalEntry[], options: { chunkChars: number; entryChars: number }): JournalEntry[] {
  const taken: JournalEntry[] = []
  let size = 0
  for (const entry of entries) {
    const content = cut(entry.content, options.entryChars)
    if (taken.length > 0 && size + content.length > options.chunkChars) break
    taken.push({ ...entry, content })
    size += content.length
  }
  return taken
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** The agent itself cannot work now (its login ran out, its limit is reached, it cannot be started): no session is
 * at fault, and trying the next one would fail the same way. */
class Blocked extends Error {}

export function digester(deps: DigestDeps, options: DigestOptions) {
  const now = deps.now ?? Date.now
  let running: Promise<DigestReport> | undefined
  let stopped = false
  const isStopped = () => stopped
  let worker: DigestWorker | undefined
  let given = 0

  const endWorker = async () => {
    const ending = worker
    worker = undefined
    given = 0
    await ending?.end()
  }

  // Digests one session as far as the hourly limit lets it. Answers how many runs it made.
  async function digestSession(session: JournalSession, state: DigestState, left: number): Promise<number> {
    let runs = 0
    let current = state
    for (;;) {
      if (runs >= left || isStopped()) break
      const entries = await deps.entriesAfter(session.session, current.cursor)
      if (entries.length === 0) {
        await deps.putState({ ...current, seen: session.updatedAt, attempts: 0, error: null })
        break
      }
      const taken = stretch(entries, options)
      const first = taken[0]
      const last = taken.at(-1)
      if (first === undefined || last === undefined) break
      if (worker === undefined || given >= options.runsPerAgent) {
        await endWorker()
        try {
          worker = await deps.start()
        } catch (err) {
          throw new Blocked(`the agent could not be started: ${messageOf(err)}`, { cause: err })
        }
      }
      const run = await deps.addRun({
        session: session.session,
        project: session.project,
        fromEntry: first.id,
        toEntry: last.id,
        entries: taken.length,
        agent: worker.id,
      })
      runs += 1
      given += 1
      let failure: string | undefined
      try {
        const turn = await worker.prompt(`Digest run ${String(run.id)}.`, { timeoutMs: options.turnTimeoutMs })
        const after = await deps.getRun(run.id)
        // A turn that ends in an error is the agent's own failure, in its own words (its login ran out, the
        // subscription's limit is reached, the provider is down), not something about this stretch.
        if (after?.state !== 'done' && turn.stopReason === 'error') {
          const reason = turn.text === '' ? 'the agent ended its turn with an error' : cut(turn.text, 500)
          await deps.failRun(run.id, reason)
          throw new Blocked(reason)
        }
        if (after?.state !== 'done')
          failure = `the agent ended its turn (${turn.stopReason}) without marking the run done${
            turn.text === '' ? '' : `: ${cut(turn.text, 300)}`
          }`
        else
          current = { ...current, cursor: last.id, summary: after.summary ?? current.summary, attempts: 0, error: null }
      } catch (err) {
        if (err instanceof Blocked) throw err
        failure = messageOf(err)
      }
      if (failure !== undefined) {
        await deps.failRun(run.id, failure)
        // A stop of the server is not the session's failure.
        if (isStopped()) break
        // After maxAttempts in a row the session is left as seen: it is tried again once it has new entries.
        const attempts = current.attempts + 1
        const gaveUp = attempts >= options.maxAttempts
        current = {
          ...current,
          attempts: gaveUp ? 0 : attempts,
          error: failure,
          seen: gaveUp ? session.updatedAt : current.seen,
        }
        await deps.putState(current)
        deps.log.warn({ session: session.session, run: run.id, reason: failure }, 'a digest run failed')
        // The agent may be stuck or gone: the next run gets a new one.
        await endWorker()
        break
      }
      const more = entries.length > taken.length
      await deps.putState({ ...current, seen: more ? current.seen : session.updatedAt })
      deps.log.info({ session: session.session, run: run.id, entries: taken.length }, 'a stretch was digested')
      if (!more) break
    }
    return runs
  }

  async function pass(only?: string): Promise<DigestReport> {
    const report: DigestReport = { sessions: 0, runs: 0, skipped: null, blocked: null }
    const used = await deps.runsSince(new Date(now() - HOUR_MS).toISOString())
    let left = options.runsPerHour - used
    if (left <= 0) return { ...report, skipped: 'the hourly limit of runs is reached' }
    const [sessions, states, service] = await Promise.all([deps.sessions(), deps.states(), deps.serviceAgents()])
    // The oldest first: the memory fills in the order things happened, so a later note can supersede an earlier one.
    const due = sessions
      .filter((s) => only === undefined || s.session === only)
      .filter((s) => !service.has(s.session))
      .filter((s) => states.get(s.session)?.seen !== s.updatedAt)
      .filter((s) => only !== undefined || now() - Date.parse(s.updatedAt) >= options.quietMs)
      .toSorted((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    try {
      for (const session of due) {
        if (left <= 0 || isStopped()) break
        const state = states.get(session.session) ?? {
          session: session.session,
          cursor: 0,
          seen: null,
          summary: '',
          attempts: 0,
          error: null,
        }
        const runs = await digestSession(session, state, left)
        left -= runs
        report.runs += runs
        report.sessions += 1
      }
    } catch (err) {
      if (!(err instanceof Blocked)) throw err
      // The pass ends here; the sessions keep their place and their count of failures, and the next pass tries again.
      report.blocked = err.message
      deps.log.warn({ reason: err.message }, 'the digesting agent cannot work; the pass is put off')
    } finally {
      await endWorker()
    }
    return report
  }

  return {
    /** One pass over the journal (or one session, whatever its age and failures); a pass that runs is joined. */
    run(only?: string): Promise<DigestReport> {
      running ??= pass(only).finally(() => {
        running = undefined
      })
      return running
    },
    busy: () => running !== undefined,
    /** Lets the pass that runs end after its current stretch, and ends its agent. */
    async stop(): Promise<void> {
      stopped = true
      await endWorker().catch(() => undefined)
      await running?.catch(() => undefined)
    },
  }
}

export interface DigestReport {
  sessions: number
  runs: number
  skipped: string | null
  // Why the pass ended early with the agent unable to work; null: it was able.
  blocked: string | null
}

export type Digester = ReturnType<typeof digester>
