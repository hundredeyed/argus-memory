// The digester over a made-up journal and a made-up agent: which sessions it takes, how it cuts them, what a done
// run and a failed run leave behind.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { cut, digester, stretch } from '../digest.ts'
import type { DigestDeps, DigestOptions, DigestRun, DigestState, JournalEntry, JournalSession } from '../digest.ts'

const NOW = Date.parse('2026-12-12T12:00:00.000Z')
const OLD = '2026-12-12T10:00:00.000Z'

const OPTIONS: DigestOptions = {
  quietMs: 20 * 60_000,
  chunkChars: 100,
  entryChars: 60,
  runsPerHour: 10,
  runsPerAgent: 2,
  maxAttempts: 2,
  turnTimeoutMs: 1000,
}

const entry = (id: number, content: string): JournalEntry => ({
  id,
  kind: id % 2 === 1 ? 'prompt' : 'response',
  at: OLD,
  content,
})

function setup(journal: Record<string, JournalEntry[]>, sessions: JournalSession[]) {
  const states = new Map<string, DigestState>()
  const runs: (DigestRun & { session: string; fromEntry: number; toEntry: number; agent: string; error?: string })[] =
    []
  const prompts: { agent: string; text: string }[] = []
  let started = 0
  let ended = 0
  let answer = { stopReason: 'end_turn', text: 'ok' }
  let refuseStart: Error | undefined
  let earlier = 0
  // What the agent does with a run: by default it marks it done, as a digesting agent does through the routes.
  let behave: (run: number) => Promise<void> = async (run) => {
    const found = runs.find((r) => r.id === run)
    if (found !== undefined) Object.assign(found, { state: 'done', summary: `summary after run ${String(run)}` })
  }
  const deps: DigestDeps = {
    sessions: async () => sessions,
    entriesAfter: async (session, after) => (journal[session] ?? []).filter((e) => e.id > after),
    serviceAgents: async () => new Set(['service-1']),
    start: async () => {
      if (refuseStart !== undefined) throw refuseStart
      started += 1
      const id = `agent-${String(started)}`
      return {
        id,
        prompt: async (text) => {
          prompts.push({ agent: id, text })
          await behave(Number(/run (\d+)/.exec(text)?.[1]))
          return answer
        },
        end: async () => {
          ended += 1
        },
      }
    },
    states: async () => new Map(states),
    putState: async (state) => {
      states.set(state.session, state)
    },
    addRun: async (run) => {
      const made = { ...run, id: runs.length + 1, state: 'running' as const, summary: null }
      runs.push(made)
      return made
    },
    getRun: async (id) => runs.find((r) => r.id === id) ?? null,
    failRun: async (id, error) => {
      const found = runs.find((r) => r.id === id)
      if (found !== undefined) Object.assign(found, { state: 'failed', error })
    },
    runsSince: async () => earlier + runs.length,
    log: { info: () => undefined, warn: () => undefined },
    now: () => NOW,
  }
  return {
    digest: digester(deps, OPTIONS),
    states,
    runs,
    prompts,
    counts: () => ({ started, ended }),
    behave: (next: (run: number) => Promise<void>) => {
      behave = next
    },
    earlier: (n: number) => {
      earlier = n
    },
    answer: (next: { stopReason: string; text: string }) => {
      answer = next
    },
    refuseStart: (err: Error | undefined) => {
      refuseStart = err
    },
  }
}

test('cut keeps both ends of a long text; stretch takes what fits, one entry at least', () => {
  assert.equal(cut('short', 100), 'short')
  const long = cut('a'.repeat(300), 100)
  assert.ok(long.length < 130)
  assert.match(long, /^a{20}\n\[\.\.\. 260 characters left out \.\.\.\]\na{20}$/)
  const entries = [entry(1, 'x'.repeat(50)), entry(2, 'y'.repeat(50)), entry(3, 'z'.repeat(50))]
  assert.deepEqual(
    stretch(entries, { chunkChars: 100, entryChars: 60 }).map((e) => e.id),
    [1, 2],
  )
  assert.deepEqual(
    stretch(entries, { chunkChars: 10, entryChars: 60 }).map((e) => e.id),
    [1],
  )
})

test('a session is digested in stretches, oldest sessions first, and its cursor and summary move with each', async () => {
  const s = setup(
    {
      a: [entry(1, 'x'.repeat(50)), entry(2, 'y'.repeat(50)), entry(3, 'z'.repeat(50))],
      b: [entry(10, 'short')],
    },
    [
      { session: 'b', project: 'p', updatedAt: '2026-12-12T11:00:00.000Z' },
      { session: 'a', project: 'p', updatedAt: OLD },
    ],
  )
  const report = await s.digest.run()
  assert.deepEqual(report, { sessions: 2, runs: 3, skipped: null, blocked: null })
  assert.deepEqual(
    s.runs.map((r) => [r.session, r.fromEntry, r.toEntry]),
    [
      ['a', 1, 2],
      ['a', 3, 3],
      ['b', 10, 10],
    ],
  )
  assert.deepEqual(s.states.get('a'), {
    session: 'a',
    cursor: 3,
    seen: OLD,
    summary: 'summary after run 2',
    attempts: 0,
    error: null,
  })
  assert.deepEqual(
    s.prompts.map((p) => p.text),
    ['Digest run 1.', 'Digest run 2.', 'Digest run 3.'],
  )
  // One agent goes through the pass, whatever the session; after runsPerAgent (2 here) a new one takes over.
  assert.deepEqual(
    s.prompts.map((p) => p.agent),
    ['agent-1', 'agent-1', 'agent-2'],
  )
  assert.deepEqual(s.counts(), { started: 2, ended: 2 })
  // Nothing new: the next pass takes nothing.
  assert.deepEqual(await s.digest.run(), { sessions: 0, runs: 0, skipped: null, blocked: null })
})

test('left alone: a session still going, the conversation of a service agent, and anything past the hourly limit', async () => {
  const s = setup({ live: [entry(1, 'a')], 'service-1': [entry(2, 'b')], old: [entry(3, 'c')] }, [
    { session: 'live', project: null, updatedAt: '2026-12-12T11:55:00.000Z' },
    { session: 'service-1', project: null, updatedAt: OLD },
    { session: 'old', project: null, updatedAt: OLD },
  ])
  assert.deepEqual(await s.digest.run(), { sessions: 1, runs: 1, skipped: null, blocked: null })
  assert.deepEqual(
    s.runs.map((r) => r.session),
    ['old'],
  )
  // Asked for by name, a session is taken whatever its age.
  assert.deepEqual(await s.digest.run('live'), { sessions: 1, runs: 1, skipped: null, blocked: null })
  s.earlier(10)
  assert.deepEqual(await s.digest.run('live'), {
    sessions: 0,
    runs: 0,
    skipped: 'the hourly limit of runs is reached',
    blocked: null,
  })
})

test('a run the agent does not mark done fails: the cursor stays, and after maxAttempts the session waits for new entries', async () => {
  const sessions = [{ session: 'a', project: null, updatedAt: OLD }]
  const s = setup({ a: [entry(1, 'one')] }, sessions)
  s.behave(async () => undefined)
  await s.digest.run()
  assert.equal(s.runs[0]?.state, 'failed')
  assert.match(s.runs[0].error ?? '', /without marking the run done/)
  assert.deepEqual([s.states.get('a')?.cursor, s.states.get('a')?.attempts, s.states.get('a')?.seen], [0, 1, null])
  await s.digest.run()
  // Twice failed: seen as it is now, so that it is not tried at every pass.
  assert.deepEqual([s.states.get('a')?.attempts, s.states.get('a')?.seen], [0, OLD])
  assert.deepEqual(await s.digest.run(), { sessions: 0, runs: 0, skipped: null, blocked: null })
  assert.equal(s.runs.length, 2)
  // A prompt that rejects (a turn that took too long) fails the run the same way.
  sessions[0] = { session: 'a', project: null, updatedAt: '2026-12-12T11:00:00.000Z' }
  s.behave(async () => {
    throw new Error('the turn took longer than 600 s')
  })
  await s.digest.run()
  assert.equal(s.runs[2]?.error, 'the turn took longer than 600 s')
  assert.deepEqual(s.counts(), { started: 3, ended: 3 })
})

test('an agent that cannot work ends the pass at once, and no session is counted a failure', async () => {
  const s = setup({ a: [entry(1, 'one')], b: [entry(2, 'two')] }, [
    { session: 'a', project: null, updatedAt: OLD },
    { session: 'b', project: null, updatedAt: OLD },
  ])
  // Its login ran out: the turn ends in an error, in the agent's words, and the run is not marked done.
  s.behave(async () => undefined)
  s.answer({ stopReason: 'error', text: 'Failed to authenticate: this login reached its time limit.' })
  const report = await s.digest.run()
  assert.deepEqual(report, {
    sessions: 0,
    runs: 0,
    skipped: null,
    blocked: 'Failed to authenticate: this login reached its time limit.',
  })
  assert.deepEqual(
    s.runs.map((r) => [r.session, r.state, r.error]),
    [['a', 'failed', 'Failed to authenticate: this login reached its time limit.']],
    'the second session was not tried',
  )
  assert.equal(s.states.size, 0, 'no session holds a failure')
  assert.deepEqual(s.counts(), { started: 1, ended: 1 })

  // An agent that cannot be started blocks the pass the same way.
  s.refuseStart(new Error('no such kind'))
  assert.equal((await s.digest.run()).blocked, 'the agent could not be started: no such kind')

  // Once it works again the same sessions are digested, as if nothing had been.
  s.refuseStart(undefined)
  s.answer({ stopReason: 'end_turn', text: 'ok' })
  s.behave(async (run) => {
    const found = s.runs.find((r) => r.id === run)
    if (found !== undefined) Object.assign(found, { state: 'done', summary: 'done' })
  })
  assert.deepEqual(await s.digest.run(), { sessions: 2, runs: 2, skipped: null, blocked: null })
  assert.deepEqual([s.states.get('a')?.cursor, s.states.get('b')?.cursor], [1, 2])
})
