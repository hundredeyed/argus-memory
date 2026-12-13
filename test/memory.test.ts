// The module in a server, against the Docker Postgres, with the journal and agents modules beside it (terminals
// without a herdr-core) and embeddings from a made-up service on this machine. The database may be the operator's
// own: every row a test writes carries a project, a topic or a session of the test's own, deleted after.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import type { FastifyInstance } from 'fastify'

import { buildServer } from '../../../src/server.ts'
import { auth, get, needStores, onlyModules, status, testConfig, TOKEN, withStores } from '../../../test/helpers.ts'
import { addRun, exportIds, exportNotes, importNotes, settleSpace } from '../db.ts'

let apps: FastifyInstance[] = []
let servers: http.Server[] = []
let cleanup: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const step of cleanup) await step()
  cleanup = []
  for (const app of apps) await app.close()
  apps = []
  for (const server of servers) server.close()
  servers = []
})

// Embeddings a test can reason about: one dimension per word of a small vocabulary, so texts that share words are
// alike and the same text is itself.
const WORDS = ['grok', 'token', 'hours', 'renews', 'quantum', 'pool', 'bits', 'restart', 'execve', 'pid']
const vectorOf = (text: string): number[] => {
  const lower = text.toLowerCase()
  const vector = WORDS.map((word) => (lower.includes(word) ? 1 : 0))
  return vector.some((x) => x > 0) ? vector : [...vector.slice(1), 1]
}

async function fakeEmbeddings(): Promise<{ url: string; asked: () => number }> {
  let asked = 0
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString()
    })
    request.on('end', () => {
      asked += 1
      const parsed: unknown = JSON.parse(body)
      const input =
        typeof parsed === 'object' && parsed !== null && 'input' in parsed && Array.isArray(parsed.input)
          ? parsed.input.map(String)
          : []
      response.setHeader('content-type', 'application/json')
      response.end(
        JSON.stringify({
          data: input.map((text, index) => ({ index, embedding: vectorOf(text) })),
          usage: { total_tokens: 10, cost: 0.000001 },
        }),
      )
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return { url: `http://127.0.0.1:${String(port)}/v1`, asked: () => asked }
}

async function start(settings: Record<string, unknown> = {}) {
  const suffix = crypto.randomUUID().slice(0, 8)
  const names = {
    project: `memtest-${suffix}`,
    session: `memtest-${suffix}`,
    topic: `memtest-${suffix}`,
    role: `memtest-${suffix}`,
    space: `mt${suffix}`,
  }
  const modulesDir = path.join(import.meta.dirname, '..', '..')
  const app = await buildServer({
    config: testConfig({
      modulesDir,
      postgres: withStores.postgres,
      modules: onlyModules(modulesDir, {
        terminals: {},
        journal: {},
        agents: { mcpPort: 0, tend: false },
        memory: { digest: false, role: names.role, openrouterApiKey: '', ...settings },
      }),
    }),
    token: TOKEN,
  })
  apps.push(app)
  cleanup.push(async () => {
    await app.pg.query('delete from memory.notes where project = $1 or space = $2', [names.project, names.space])
    await app.pg.query('delete from memory.remotes where name = $1', [names.space])
    await app.pg.query('delete from memory.topics where slug like $1', [`${names.topic}%`])
    await app.pg.query('delete from memory.runs where session = $1', [names.session])
    await app.pg.query('delete from memory.sessions where session = $1', [names.session])
    await app.pg.query('delete from journal.entries where project = $1', [names.project])
    await app.pg.query('delete from agents.roles where name = $1', [names.role])
    await app.pg.query('delete from agents.profiles where name = $1', [names.role])
  })
  // Two entries of one journal session: a prompt and its answer.
  const say = async (kind: 'prompts' | 'responses', content: string, replyTo?: number) => {
    const answer = await app.inject({
      method: 'POST',
      url: `/api/journal/${kind}`,
      headers: auth,
      payload: {
        content,
        project: names.project,
        meta: { session: names.session, via: 'agent' },
        ...(replyTo !== undefined && { replyTo }),
      },
    })
    assert.equal(answer.statusCode, 201, answer.body)
    return answer.json<{ id: number }>().id
  }
  const asked = await say('prompts', 'How long does the Grok token last?')
  const answered = await say('responses', 'Six hours; only Grok Build renews it.', asked)
  return { app, names, entries: [asked, answered] }
}

const send = (app: FastifyInstance, method: 'POST' | 'DELETE', url: string, payload?: object, headers: object = {}) =>
  app.inject({
    method,
    url: `/api/memory${url}`,
    headers: { ...auth, ...headers },
    ...(payload !== undefined && { payload }),
  })

interface NoteAnswer {
  id: number
  title: string
  topic: string | null
  project: string | null
  origin: string
  supersededBy: number | null
  sources: { source: string; ref: string; session: string | null }[]
}

const grok = (names: { project: string; topic: string }, entries: number[]) => ({
  kind: 'fact',
  title: "Grok Build's token lasts six hours",
  text: "Grok Build's token lasts six hours and only Grok Build renews it; the usage module runs Grok for a moment to renew it.",
  topic: names.topic,
  topicTitle: 'The usage module',
  project: names.project,
  entries,
})

test('a note is written with its sources and topic, found by its words, and deleted', needStores, async () => {
  const { app, names, entries } = await start()
  assert.deepEqual((await status(app)).memory, ['running', undefined])

  const made = await send(app, 'POST', '/notes', grok(names, entries), { 'x-argus-agent': 'a1b2c3' })
  assert.equal(made.statusCode, 201, made.body)
  const { note, similar } = made.json<{ note: NoteAnswer; similar: unknown[] }>()
  assert.deepEqual(similar, [])
  assert.equal(note.origin, 'agent:a1b2c3')
  assert.deepEqual(
    note.sources.map((s) => [s.source, s.ref, s.session]),
    entries.map((id) => ['journal', String(id), names.session]),
  )

  const topics = (await get(app, '/api/memory/topics')).json<{
    topics: { slug: string; title: string; notes: number }[]
  }>()
  assert.deepEqual(
    topics.topics.filter((t) => t.slug === names.topic).map((t) => [t.title, t.notes]),
    [['The usage module', 1]],
  )
  const page = (await get(app, `/api/memory/topics/${names.topic}`)).json<{ notes: NoteAnswer[] }>()
  assert.deepEqual(
    page.notes.map((n) => n.id),
    [note.id],
  )

  // Without embeddings a search goes by words, in either language's stems, any word matching.
  const found = (
    await get(app, `/api/memory/search?q=${encodeURIComponent('when are tokens renewed')}&project=${names.project}`)
  ).json<{
    notes: (NoteAnswer & { score: number; similarity: number | null })[]
    mode: string
  }>()
  assert.equal(found.mode, 'words')
  assert.deepEqual(
    found.notes.map((n) => [n.id, n.similarity]),
    [[note.id, null]],
  )
  const none = (await get(app, `/api/memory/search?q=kubernetes&project=${names.project}`)).json<{ notes: unknown[] }>()
  assert.deepEqual(none.notes, [])

  assert.equal((await send(app, 'POST', '/notes', { ...grok(names, [999_999_999]) })).statusCode, 400, 'no such entry')
  assert.equal((await send(app, 'DELETE', `/notes/${String(note.id)}`)).statusCode, 204)
  assert.equal((await get(app, `/api/memory/notes/${String(note.id)}`)).statusCode, 404)
})

test('with embeddings: found by meaning, a near copy refused, a newer note supersedes', needStores, async () => {
  const fake = await fakeEmbeddings()
  const { app, names, entries } = await start({ openrouterApiKey: 'test-key', embeddingsUrl: fake.url })

  const first = (await send(app, 'POST', '/notes', grok(names, [entries[0] ?? 0]))).json<{ note: NoteAnswer }>().note
  const other = await send(app, 'POST', '/notes', {
    kind: 'decision',
    title: 'The server restarts in place',
    text: 'The server restarts itself with execve so that its pid stays.',
    project: names.project,
  })
  assert.equal(other.statusCode, 201, other.body)

  // The same thing said again is refused, and says which note it repeats.
  const again = await send(app, 'POST', '/notes', {
    ...grok(names, entries),
    title: 'The Grok token lasts six hours',
    text: 'A Grok token is good for six hours; Grok renews it.',
  })
  assert.equal(again.statusCode, 409, again.body)
  assert.equal(again.json<{ code: string }>().code, 'MEMORY_DUPLICATE')
  assert.match(again.json<{ message: string }>().message, new RegExp(`note ${String(first.id)} says nearly the same`))

  // The same thing came up again: its entries are added to the note there.
  const more = await send(app, 'POST', `/notes/${String(first.id)}/sources`, { entries: [entries[1] ?? 0] })
  assert.equal(more.statusCode, 200, more.body)
  assert.equal(more.json<NoteAnswer>().sources.length, 2)

  // A search in other words finds it by meaning, and not the note about something else first.
  const search = async (q: string, extra = '') =>
    (await get(app, `/api/memory/search?q=${encodeURIComponent(q)}&project=${names.project}${extra}`)).json<{
      notes: (NoteAnswer & { similarity: number | null })[]
      mode: string
    }>()
  const found = await search('grok hours')
  assert.equal(found.mode, 'hybrid')
  assert.equal(found.notes[0]?.id, first.id)
  assert.ok((found.notes[0].similarity ?? 0) > 0.5)

  // What was learned later replaces it: the old note is left out of a search unless asked for.
  const newer = await send(app, 'POST', '/notes', {
    ...grok(names, entries),
    title: 'The Grok token now lasts twelve hours',
    text: 'Since Grok Build 1.1 the Grok token lasts twelve hours, not six.',
    supersedes: [first.id],
  })
  assert.equal(newer.statusCode, 201, newer.body)
  const newerId = newer.json<{ note: NoteAnswer }>().note.id
  assert.equal((await get(app, `/api/memory/notes/${String(first.id)}`)).json<NoteAnswer>().supersededBy, newerId)
  assert.ok(!(await search('grok token hours')).notes.some((n) => n.id === first.id))
  assert.ok((await search('grok token hours', '&superseded=true')).notes.some((n) => n.id === first.id))

  const state = (await get(app, '/api/memory/status')).json<{
    embeddings: { configured: boolean; pending: number; error: string | null }
  }>()
  assert.equal(state.embeddings.configured, true)
  assert.equal(state.embeddings.error, null)
})

test('a digest run gives its agent the stretch and what to do, and is marked done once', needStores, async () => {
  const { app, names, entries } = await start()
  const [from, to] = entries
  assert.ok(from !== undefined && to !== undefined)
  const run = await addRun(app.pg, {
    session: names.session,
    project: names.project,
    fromEntry: from,
    toEntry: to,
    entries: 2,
    agent: 'w1',
  })
  const task = (await get(app, `/api/memory/runs/${String(run.id)}`)).json<{
    instructions: string
    summary: string
    entries: { id: number; kind: string; text: string }[]
  }>()
  assert.match(task.instructions, new RegExp(`POST /api/memory/runs/${String(run.id)}/done`))
  assert.match(task.instructions, /Write in English/)
  assert.equal(task.summary, '')
  assert.deepEqual(
    task.entries.map((e) => [e.id, e.kind, e.text]),
    [
      [from, 'prompt', 'How long does the Grok token last?'],
      [to, 'response', 'Six hours; only Grok Build renews it.'],
    ],
  )

  // A note written in the run takes the run's project and is the digest's.
  const { topicTitle: _title, project: _project, ...bare } = grok(names, entries)
  const made = await send(app, 'POST', '/notes', { ...bare, run: run.id })
  assert.equal(made.statusCode, 201, made.body)
  assert.deepEqual(
    [made.json<{ note: NoteAnswer }>().note.origin, made.json<{ note: NoteAnswer }>().note.project],
    ['digest', names.project],
  )

  const done = await send(app, 'POST', `/runs/${String(run.id)}/done`, { summary: 'They talked about Grok tokens.' })
  assert.equal(done.statusCode, 200, done.body)
  assert.deepEqual([done.json<{ state: string }>().state, done.json<{ notes: number }>().notes], ['done', 1])
  assert.equal((await send(app, 'POST', `/runs/${String(run.id)}/done`, { summary: 'again' })).statusCode, 409)
  assert.equal((await get(app, '/api/memory/runs/999999999')).statusCode, 404)

  const state = (await get(app, '/api/memory/status')).json<{
    digest: { enabled: boolean; role: string }
    embeddings: { configured: boolean }
  }>()
  assert.deepEqual([state.digest.enabled, state.digest.role, state.embeddings.configured], [false, names.role, false])
  // The role and its profile were made at the start.
  const roles = (await get(app, '/api/agents/roles')).json<{
    roles: { name: string; kind: string; options: unknown; profile: string }[]
  }>()
  assert.deepEqual(
    roles.roles.filter((r) => r.name === names.role).map((r) => [r.kind, r.options, r.profile]),
    [['claude', { model: 'haiku' }, names.role]],
  )
})

test(
  "another server's notes are kept in a space of their own: found with the local ones, never changed here",
  needStores,
  async () => {
    const { app, names, entries } = await start()
    const local = (await send(app, 'POST', '/notes', grok(names, entries))).json<{ note: NoteAnswer }>().note

    // What this server exports is its own notes, oldest change first, and their ids.
    const exported = (await exportNotes(app.pg, { at: null, id: 0 }, 500)).filter((n) => n.project === names.project)
    assert.deepEqual(
      exported.map((n) => [n.id, n.topic, n.topicTitle, n.sources.length]),
      [[local.id, names.topic, 'The usage module', 2]],
    )
    const route = (await get(app, '/api/memory/export?afterId=0&limit=500')).json<{
      notes: { id: number; updatedAt: string }[]
    }>()
    const mine = route.notes.find((n) => n.id === local.id)
    assert.match(mine?.updatedAt ?? '', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
    assert.ok((await exportIds(app.pg)).includes(local.id))
    // Asked after that note, it is not given again.
    const after = await exportNotes(app.pg, { at: mine?.updatedAt ?? null, id: local.id }, 500)
    assert.ok(!after.some((n) => n.id === local.id))

    // Two notes of another server, the second replacing the first, under a topic slug this server uses too.
    const theirs = (id: number, title: string, supersededBy: number | null) => ({
      id,
      kind: 'fact',
      title,
      text: `${title}. The runshield controller needs a restart after a config change.`,
      topic: names.topic,
      topicTitle: 'Their usage topic',
      project: 'runshield',
      importance: 2,
      at: '2026-12-12T10:00:00.000Z',
      origin: 'digest',
      supersededBy,
      updatedAt: '2026-12-12T10:00:00.000Z',
      sources: [{ source: 'journal', ref: '77', session: 'their-session', at: '2026-12-12T10:00:00.000Z' }],
    })
    await importNotes(app.pg, names.space, [
      theirs(7001, 'Runshield restarts by hand', 7002),
      theirs(7002, 'Runshield restarts itself', null),
    ])
    assert.equal(await settleSpace(app.pg, names.space, [7001, 7002]), 0)

    const found = (await get(app, `/api/memory/search?q=runshield%20controller%20restart&space=${names.space}`)).json<{
      notes: (NoteAnswer & { space: string })[]
    }>()
    assert.deepEqual(
      found.notes.map((n) => [n.space, n.title, n.sources[0]?.session]),
      [[names.space, 'Runshield restarts itself', 'their-session']],
      'the replaced copy is left out, as it is there',
    )
    // Without a space every space is searched; with local, only this server's own.
    const all = (await get(app, '/api/memory/search?q=runshield%20controller%20restart&limit=50')).json<{
      notes: { id: number }[]
    }>()
    const copied = found.notes[0]
    assert.ok(copied !== undefined && all.notes.some((n) => n.id === copied.id))
    const own = (await get(app, '/api/memory/search?q=runshield%20controller%20restart&space=local&limit=50')).json<{
      notes: { id: number }[]
    }>()
    assert.ok(!own.notes.some((n) => n.id === copied.id))

    // The same slug is two topics, one per space.
    const topics = (await get(app, '/api/memory/topics')).json<{
      topics: { space: string; slug: string; title: string; notes: number }[]
    }>()
    assert.deepEqual(
      topics.topics
        .filter((t) => t.slug === names.topic)
        .map((t) => [t.space, t.title, t.notes])
        .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [
        ['local', 'The usage module', 1],
        [names.space, 'Their usage topic', 1],
      ].toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    )
    const page = (await get(app, `/api/memory/topics/${names.topic}?space=${names.space}`)).json<{
      notes: { id: number }[]
    }>()
    assert.deepEqual(
      page.notes.map((n) => n.id),
      [copied.id],
    )

    // A copy is the other server's to change.
    assert.equal((await send(app, 'DELETE', `/notes/${String(copied.id)}`)).statusCode, 409)
    const more = await send(app, 'POST', `/notes/${String(copied.id)}/sources`, { entries })
    assert.equal(more.json<{ code: string }>().code, 'MEMORY_COPIED')

    // Changed there: replaced here by its id. Deleted there: gone here, and what it had replaced holds again.
    await importNotes(app.pg, names.space, [{ ...theirs(7001, 'Runshield restarts by hand', null), importance: 3 }])
    assert.equal(await settleSpace(app.pg, names.space, [7001]), 1)
    const left = (await get(app, `/api/memory/notes?space=${names.space}`)).json<{
      notes: { title: string; importance: number; supersededBy: number | null }[]
    }>()
    assert.deepEqual(
      left.notes.map((n) => [n.title, n.importance, n.supersededBy]),
      [['Runshield restarts by hand', 3, null]],
    )
  },
)

const sessionsOf = async (app: FastifyInstance) =>
  (await get(app, '/api/journal/sessions?limit=500')).json<{ sessions: { session: string }[] }>().sessions

test("the conversations of the server's own agents leave the journal when the module starts", needStores, async () => {
  const first = await start()
  const worker = `w${first.names.session}`
  cleanup.push(async () => {
    const [open] = apps
    if (open === undefined) return
    await open.pg.query('delete from agents.service where agent = $1', [worker])
    await open.pg.query('delete from journal.ignored where session = $1', [worker])
    await open.pg.query("delete from journal.entries where meta->>'session' = $1", [worker])
  })
  // An agent started in a role, with a turn the journal recorded before anyone told it not to.
  await first.app.pg.query('insert into agents.service (agent, role) values ($1, $2)', [worker, first.names.role])
  const said = await first.app.inject({
    method: 'POST',
    url: '/api/journal/prompts',
    headers: auth,
    payload: { content: 'Digest run 1.', project: first.names.project, meta: { session: worker, via: 'agent' } },
  })
  assert.equal(said.statusCode, 201, said.body)
  assert.ok((await sessionsOf(first.app)).some((s) => s.session === worker))

  const again = await start()
  const sessions = await sessionsOf(again.app)
  assert.ok(!sessions.some((s) => s.session === worker), "the agent's conversation is gone")
  assert.ok(
    sessions.some((s) => s.session === first.names.session),
    "a person's conversation stays",
  )
})
