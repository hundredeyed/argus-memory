// What the memory keeps in Postgres (schema memory): the notes with where each came from, the topics, how far each
// journal session has been digested, and the digest runs.
import type { ArgusApp } from 'argus'

type Pg = ArgusApp['pg']

export const KINDS = ['decision', 'fact', 'howto', 'problem', 'preference', 'plan'] as const
export type Kind = (typeof KINDS)[number]

// Made once, by whichever server starts first: the lock is named after the module and ends with the transaction.
export async function prepare(pg: Pg): Promise<void> {
  await pg.transact(async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtext('memory'))")
    await client.query('create schema if not exists memory')
    await client.query(`create table if not exists memory.topics (
      slug text primary key,
      title text not null,
      summary text not null default '',
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`)
    // text is what a note says and what its embedding is made from: kept as written, so that another embedding
    // model can be given the same words. tsv finds a note by its words in Russian and in English.
    await client.query(`create table if not exists memory.notes (
      id bigserial primary key,
      kind text not null,
      title text not null,
      text text not null,
      topic text,
      project text,
      importance smallint not null default 2,
      at timestamptz not null default now(),
      origin text not null,
      run bigint,
      superseded_by bigint,
      embedding real[],
      embedding_model text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      tsv tsvector generated always as (
        to_tsvector('russian'::regconfig, title || ' ' || text) || to_tsvector('english'::regconfig, title || ' ' || text)
      ) stored
    )`)
    await client.query('create index if not exists notes_tsv on memory.notes using gin (tsv)')
    await client.query('create index if not exists notes_topic on memory.notes (topic)')
    // Where a note came from: source names the kind of place (journal: an entry of the journal, ref its id).
    await client.query(`create table if not exists memory.note_sources (
      note bigint not null references memory.notes (id) on delete cascade,
      source text not null,
      ref text not null,
      session text,
      at timestamptz,
      primary key (note, source, ref)
    )`)
    await client.query(`create table if not exists memory.sessions (
      session text primary key,
      cursor bigint not null default 0,
      seen text,
      summary text not null default '',
      attempts integer not null default 0,
      error text,
      updated_at timestamptz not null default now()
    )`)
    await client.query(`create table if not exists memory.runs (
      id bigserial primary key,
      session text not null,
      project text,
      from_entry bigint not null,
      to_entry bigint not null,
      entries integer not null,
      state text not null default 'running',
      agent text,
      summary text,
      error text,
      started_at timestamptz not null default now(),
      ended_at timestamptz
    )`)
    await client.query('create index if not exists runs_started on memory.runs (started_at desc)')
    // Spaces (0.2.0): a note is this server's own (local) or the copy of a note of another server, kept under that
    // server's name with the id it has there. A topic belongs to a space too: two servers may use one slug.
    await client.query("alter table memory.notes add column if not exists space text not null default 'local'")
    await client.query('alter table memory.notes add column if not exists remote_id bigint')
    await client.query('alter table memory.notes add column if not exists remote_superseded_by bigint')
    await client.query(
      'create unique index if not exists notes_remote on memory.notes (space, remote_id) where remote_id is not null',
    )
    await client.query("alter table memory.topics add column if not exists space text not null default 'local'")
    await client.query(`do $$ begin
      if exists (select 1 from pg_constraint where conname = 'topics_pkey' and conrelid = 'memory.topics'::regclass
                   and array_length(conkey, 1) = 1) then
        alter table memory.topics drop constraint topics_pkey;
        alter table memory.topics add primary key (space, slug);
      end if;
    end $$`)
    // A server of 0.1.x still running on this database inserts topics by slug alone; the index that let it was put
    // back by hand on 2026-12-12 and goes with the first start of this version.
    await client.query('drop index if exists memory.topics_slug_compat')
    // How far each other server has been copied: the time and id of the last note taken.
    await client.query(`create table if not exists memory.remotes (
      name text primary key,
      cursor_at timestamptz,
      cursor_id bigint not null default 0,
      synced_at timestamptz,
      error text
    )`)
  })
}

export interface Source {
  source: string
  ref: string
  session: string | null
  at: string | null
}

export const LOCAL = 'local'

export interface Note {
  id: number
  // local: this server's own; else the name of the server it was copied from.
  space: string
  kind: string
  title: string
  text: string
  topic: string | null
  project: string | null
  importance: number
  at: string
  origin: string
  run: number | null
  supersededBy: number | null
  createdAt: string
  updatedAt: string
  sources: Source[]
}

interface NoteRow {
  id: string
  space: string
  kind: string
  title: string
  text: string
  topic: string | null
  project: string | null
  importance: number
  at: Date
  origin: string
  run: string | null
  superseded_by: string | null
  created_at: Date
  updated_at: Date
  sources: { source: string; ref: string; session: string | null; at: string | null }[] | null
}

const NOTE_COLUMNS = `n.id, n.space, n.kind, n.title, n.text, n.topic, n.project, n.importance, n.at, n.origin, n.run,
  n.superseded_by, n.created_at, n.updated_at,
  (select json_agg(json_build_object('source', s.source, 'ref', s.ref, 'session', s.session, 'at', s.at)
     order by s.at nulls last, s.ref)
   from memory.note_sources s where s.note = n.id) as sources`

const toNote = (row: NoteRow): Note => ({
  id: Number(row.id),
  space: row.space,
  kind: row.kind,
  title: row.title,
  text: row.text,
  topic: row.topic,
  project: row.project,
  importance: row.importance,
  at: row.at.toISOString(),
  origin: row.origin,
  run: row.run === null ? null : Number(row.run),
  supersededBy: row.superseded_by === null ? null : Number(row.superseded_by),
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
  sources: (row.sources ?? []).map((s) => ({ ...s, at: s.at === null ? null : new Date(s.at).toISOString() })),
})

export interface NewNote {
  kind: string
  title: string
  text: string
  topic: string | null
  topicTitle: string | null
  project: string | null
  importance: number
  at: string | null
  origin: string
  run: number | null
  sources: Source[]
  supersedes: number[]
  embedding: number[] | null
  embeddingModel: string | null
}

/** Adds a note with its sources, makes its topic when it is new, and marks the notes it supersedes. */
export async function addNote(pg: Pg, note: NewNote): Promise<Note> {
  const id = await pg.transact(async (client) => {
    if (note.topic !== null)
      await client.query(
        `insert into memory.topics (space, slug, title) values ('local', $1, $2)
         on conflict (space, slug) do update set updated_at = now()`,
        [note.topic, note.topicTitle ?? note.topic],
      )
    const { rows } = await client.query<{ id: string }>(
      `insert into memory.notes (kind, title, text, topic, project, importance, at, origin, run, embedding, embedding_model)
       values ($1, $2, $3, $4, $5, $6, coalesce($7::timestamptz, now()), $8, $9, $10, $11) returning id`,
      [
        note.kind,
        note.title,
        note.text,
        note.topic,
        note.project,
        note.importance,
        note.at,
        note.origin,
        note.run,
        note.embedding,
        note.embeddingModel,
      ],
    )
    const [row] = rows
    if (row === undefined) throw new Error('the insert returned no row')
    for (const s of note.sources)
      await client.query(
        `insert into memory.note_sources (note, source, ref, session, at) values ($1, $2, $3, $4, $5)
         on conflict do nothing`,
        [row.id, s.source, s.ref, s.session, s.at],
      )
    if (note.supersedes.length > 0)
      await client.query(
        `update memory.notes set superseded_by = $1, updated_at = now()
         where id = any($2::bigint[]) and id <> $1 and space = 'local'`,
        [row.id, note.supersedes],
      )
    return Number(row.id)
  })
  const made = await getNote(pg, id)
  if (made === null) throw new Error('the note is not there after the insert')
  return made
}

export async function getNote(pg: Pg, id: number): Promise<Note | null> {
  const { rows } = await pg.query<NoteRow>(`select ${NOTE_COLUMNS} from memory.notes n where n.id = $1`, [id])
  const [row] = rows
  return row === undefined ? null : toNote(row)
}

/** Adds sources to a note; its time moves to the newest of them. False when there is no such note. */
export async function addSources(pg: Pg, id: number, sources: Source[]): Promise<boolean> {
  return pg.transact(async (client) => {
    const found = await client.query('select 1 from memory.notes where id = $1 for update', [id])
    if ((found.rowCount ?? 0) === 0) return false
    for (const s of sources)
      await client.query(
        `insert into memory.note_sources (note, source, ref, session, at) values ($1, $2, $3, $4, $5)
         on conflict do nothing`,
        [id, s.source, s.ref, s.session, s.at],
      )
    await client.query(
      `update memory.notes n set updated_at = now(),
         at = greatest(n.at, coalesce((select max(s.at) from memory.note_sources s where s.note = n.id), n.at))
       where n.id = $1`,
      [id],
    )
    return true
  })
}

export async function deleteNote(pg: Pg, id: number): Promise<boolean> {
  return pg.transact(async (client) => {
    await client.query('update memory.notes set superseded_by = null, updated_at = now() where superseded_by = $1', [
      id,
    ])
    const { rowCount } = await client.query('delete from memory.notes where id = $1', [id])
    return (rowCount ?? 0) > 0
  })
}

export interface Filter {
  topic?: string | undefined
  project?: string | undefined
  kind?: string | undefined
  // local, or the name of another server whose notes were copied; absent: every space.
  space?: string | undefined
  // Notes a newer one replaced are left out unless this is true.
  superseded?: boolean | undefined
}

function where(filter: Filter, values: unknown[]): string {
  const parts: string[] = []
  const add = (sql: string, value: unknown) => {
    values.push(value)
    parts.push(sql.replace('?', `$${String(values.length)}`))
  }
  if (filter.topic !== undefined) add('n.topic = ?', filter.topic)
  if (filter.project !== undefined) add('n.project = ?', filter.project)
  if (filter.kind !== undefined) add('n.kind = ?', filter.kind)
  if (filter.space !== undefined) add('n.space = ?', filter.space)
  if (filter.superseded !== true) parts.push('n.superseded_by is null')
  return parts.length === 0 ? 'true' : parts.join(' and ')
}

/** The notes whose words match any word of the query (Russian and English stems), the best first. */
export async function searchText(pg: Pg, query: string, filter: Filter, limit: number): Promise<Note[]> {
  const values: unknown[] = [query]
  const cond = where(filter, values)
  values.push(limit)
  // Any word may match, not all: a question in a sentence shares only some words with the note that answers it.
  const { rows } = await pg.query<NoteRow>(
    `with words as (
       select nullif(replace(plainto_tsquery('russian'::regconfig, $1)::text, '&', '|'), '')::tsquery as ru,
              nullif(replace(plainto_tsquery('english'::regconfig, $1)::text, '&', '|'), '')::tsquery as en
     ), q as (
       select case when ru is null then en when en is null then ru else ru || en end as query from words
     )
     select ${NOTE_COLUMNS} from memory.notes n, q
     where q.query is not null and n.tsv @@ q.query and ${cond}
     order by ts_rank_cd(n.tsv, q.query) desc, n.at desc limit $${String(values.length)}`,
    values,
  )
  return rows.map(toNote)
}

/** The notes of these ids that pass the filter. */
export async function notesByIds(pg: Pg, ids: number[], filter: Filter): Promise<Note[]> {
  if (ids.length === 0) return []
  const values: unknown[] = [ids]
  const cond = where(filter, values)
  const { rows } = await pg.query<NoteRow>(
    `select ${NOTE_COLUMNS} from memory.notes n where n.id = any($1::bigint[]) and ${cond}`,
    values,
  )
  return rows.map(toNote)
}

/** The newest notes that pass the filter. */
export async function listNotes(pg: Pg, filter: Filter, limit: number): Promise<Note[]> {
  const values: unknown[] = []
  const cond = where(filter, values)
  values.push(limit)
  const { rows } = await pg.query<NoteRow>(
    `select ${NOTE_COLUMNS} from memory.notes n where ${cond} order by n.at desc, n.id desc limit $${String(values.length)}`,
    values,
  )
  return rows.map(toNote)
}

/** Every note's embedding made with this model (the notes a newer one replaced too: a search may ask for them). */
export async function embeddings(pg: Pg, model: string): Promise<{ id: number; embedding: number[] }[]> {
  const { rows } = await pg.query<{ id: string; embedding: number[] }>(
    'select id, embedding from memory.notes where embedding is not null and embedding_model = $1',
    [model],
  )
  return rows.map((row) => ({ id: Number(row.id), embedding: row.embedding }))
}

/** Notes without an embedding of this model, the oldest first. */
export async function unembedded(pg: Pg, model: string, limit: number): Promise<{ id: number; words: string }[]> {
  const { rows } = await pg.query<{ id: string; title: string; text: string }>(
    `select id, title, text from memory.notes
     where embedding is null or embedding_model is distinct from $1 order by id limit $2`,
    [model, limit],
  )
  return rows.map((row) => ({ id: Number(row.id), words: wordsOf(row) }))
}

export async function setEmbedding(pg: Pg, id: number, embedding: number[], model: string): Promise<void> {
  await pg.query('update memory.notes set embedding = $2, embedding_model = $3 where id = $1', [id, embedding, model])
}

/** What a note's embedding is made from. */
export const wordsOf = (note: { title: string; text: string }): string => `${note.title}\n${note.text}`

export interface Topic {
  space: string
  slug: string
  title: string
  summary: string
  notes: number
  updatedAt: string
}

interface TopicRow {
  space: string
  slug: string
  title: string
  summary: string
  notes: string
  updated_at: Date
}

const TOPIC_COLUMNS = `t.space, t.slug, t.title, t.summary, t.updated_at,
  (select count(*) from memory.notes n
   where n.topic = t.slug and n.space = t.space and n.superseded_by is null) as notes`

const toTopic = (row: TopicRow): Topic => ({
  space: row.space,
  slug: row.slug,
  title: row.title,
  summary: row.summary,
  notes: Number(row.notes),
  updatedAt: row.updated_at.toISOString(),
})

/** The topics, the latest changed first; of one space when it is named. */
export async function topics(pg: Pg, options: { space?: string | undefined; limit?: number } = {}): Promise<Topic[]> {
  const { rows } = await pg.query<TopicRow>(
    `select ${TOPIC_COLUMNS} from memory.topics t
     where ($1::text is null or t.space = $1) order by t.updated_at desc limit $2`,
    [options.space ?? null, options.limit ?? 1000],
  )
  return rows.map(toTopic)
}

export async function topic(pg: Pg, slug: string, space: string): Promise<Topic | null> {
  const { rows } = await pg.query<TopicRow>(
    `select ${TOPIC_COLUMNS} from memory.topics t where t.slug = $1 and t.space = $2`,
    [slug, space],
  )
  const [row] = rows
  return row === undefined ? null : toTopic(row)
}

/** How far a journal session has been digested. */
export interface SessionState {
  session: string
  // The id of the last journal entry digested; 0: none yet.
  cursor: number
  // The journal's updatedAt of the session when it was last found fully digested.
  seen: string | null
  summary: string
  attempts: number
  error: string | null
}

export async function sessionStates(pg: Pg): Promise<Map<string, SessionState>> {
  const { rows } = await pg.query<{
    session: string
    cursor: string
    seen: string | null
    summary: string
    attempts: number
    error: string | null
  }>('select session, cursor, seen, summary, attempts, error from memory.sessions')
  return new Map(rows.map((row) => [row.session, { ...row, cursor: Number(row.cursor) }]))
}

export async function sessionState(pg: Pg, session: string): Promise<SessionState> {
  return (
    (await sessionStates(pg)).get(session) ?? { session, cursor: 0, seen: null, summary: '', attempts: 0, error: null }
  )
}

export async function putSession(pg: Pg, state: SessionState): Promise<void> {
  await pg.query(
    `insert into memory.sessions (session, cursor, seen, summary, attempts, error) values ($1, $2, $3, $4, $5, $6)
     on conflict (session) do update set cursor = excluded.cursor, seen = excluded.seen, summary = excluded.summary,
       attempts = excluded.attempts, error = excluded.error, updated_at = now()`,
    [state.session, state.cursor, state.seen, state.summary, state.attempts, state.error],
  )
}

/** One stretch of a session given to a digester. */
export interface Run {
  id: number
  session: string
  project: string | null
  fromEntry: number
  toEntry: number
  entries: number
  state: 'running' | 'done' | 'failed'
  agent: string | null
  summary: string | null
  error: string | null
  notes: number
  startedAt: string
  endedAt: string | null
}

interface RunRow {
  id: string
  session: string
  project: string | null
  from_entry: string
  to_entry: string
  entries: number
  state: 'running' | 'done' | 'failed'
  agent: string | null
  summary: string | null
  error: string | null
  notes: string
  started_at: Date
  ended_at: Date | null
}

const RUN_COLUMNS = `r.id, r.session, r.project, r.from_entry, r.to_entry, r.entries, r.state, r.agent, r.summary,
  r.error, r.started_at, r.ended_at, (select count(*) from memory.notes n where n.run = r.id) as notes`

const toRun = (row: RunRow): Run => ({
  id: Number(row.id),
  session: row.session,
  project: row.project,
  fromEntry: Number(row.from_entry),
  toEntry: Number(row.to_entry),
  entries: row.entries,
  state: row.state,
  agent: row.agent,
  summary: row.summary,
  error: row.error,
  notes: Number(row.notes),
  startedAt: row.started_at.toISOString(),
  endedAt: row.ended_at === null ? null : row.ended_at.toISOString(),
})

export async function addRun(
  pg: Pg,
  run: { session: string; project: string | null; fromEntry: number; toEntry: number; entries: number; agent: string },
): Promise<Run> {
  const { rows } = await pg.query<{ id: string }>(
    `insert into memory.runs (session, project, from_entry, to_entry, entries, agent) values ($1, $2, $3, $4, $5, $6)
     returning id`,
    [run.session, run.project, run.fromEntry, run.toEntry, run.entries, run.agent],
  )
  const [row] = rows
  if (row === undefined) throw new Error('the insert returned no row')
  const made = await getRun(pg, Number(row.id))
  if (made === null) throw new Error('the run is not there after the insert')
  return made
}

export async function getRun(pg: Pg, id: number): Promise<Run | null> {
  const { rows } = await pg.query<RunRow>(`select ${RUN_COLUMNS} from memory.runs r where r.id = $1`, [id])
  const [row] = rows
  return row === undefined ? null : toRun(row)
}

/** Ends a run that still runs: done with the conversation's summary, or failed with the reason. False when it had
 * ended already or is not there. */
export async function endRun(
  pg: Pg,
  id: number,
  end: { state: 'done'; summary: string } | { state: 'failed'; error: string },
): Promise<boolean> {
  const { rowCount } = await pg.query(
    `update memory.runs set state = $2, summary = $3, error = $4, ended_at = now() where id = $1 and state = 'running'`,
    [id, end.state, end.state === 'done' ? end.summary : null, end.state === 'failed' ? end.error : null],
  )
  return (rowCount ?? 0) > 0
}

/** Runs left running by a server that stopped: nobody waits for them any more. Only those older than any turn may
 * last: another server on the same database (a test's, say) may be in the middle of a younger one. */
export async function failStaleRuns(pg: Pg): Promise<void> {
  await pg.query(
    `update memory.runs set state = 'failed', error = 'the server stopped while it ran', ended_at = now()
     where state = 'running' and started_at < now() - interval '30 minutes'`,
  )
}

export async function recentRuns(pg: Pg, limit: number): Promise<Run[]> {
  const { rows } = await pg.query<RunRow>(`select ${RUN_COLUMNS} from memory.runs r order by r.id desc limit $1`, [
    limit,
  ])
  return rows.map(toRun)
}

/** How many runs started since a time: what the hourly limit counts. */
export async function runsSince(pg: Pg, since: string): Promise<number> {
  const { rows } = await pg.query<{ count: string }>('select count(*) from memory.runs where started_at >= $1', [since])
  return Number(rows[0]?.count ?? 0)
}

/** The notes this server copied from another, by that server's name: how many, and how many of them hold. */
export async function spaceCounts(pg: Pg): Promise<Map<string, { notes: number; superseded: number }>> {
  const { rows } = await pg.query<{ space: string; notes: string; superseded: string }>(
    `select space, count(*) filter (where superseded_by is null) as notes,
            count(*) filter (where superseded_by is not null) as superseded
     from memory.notes group by space`,
  )
  return new Map(rows.map((row) => [row.space, { notes: Number(row.notes), superseded: Number(row.superseded) }]))
}

/** This server's own notes and topics. */
export async function counts(pg: Pg): Promise<{ notes: number; superseded: number; topics: number }> {
  const { rows } = await pg.query<{ notes: string; superseded: string; topics: string }>(
    `select (select count(*) from memory.notes where superseded_by is null and space = 'local') as notes,
            (select count(*) from memory.notes where superseded_by is not null and space = 'local') as superseded,
            (select count(*) from memory.topics where space = 'local') as topics`,
  )
  const [row] = rows
  return { notes: Number(row?.notes ?? 0), superseded: Number(row?.superseded ?? 0), topics: Number(row?.topics ?? 0) }
}

/** A note as one server gives it to another that copies it. */
export interface Exported {
  id: number
  kind: string
  title: string
  text: string
  topic: string | null
  topicTitle: string | null
  project: string | null
  importance: number
  at: string
  origin: string
  supersededBy: number | null
  updatedAt: string
  sources: Source[]
}

interface ExportedRow extends NoteRow {
  topic_title: string | null
  cursor_at: string
}

/**
 * This server's own notes changed after a point, the oldest change first: what another server asks for to keep its
 * copy. The point is a time (to the millisecond, as the answer says it) and the id of the last note taken at it.
 */
export async function exportNotes(
  pg: Pg,
  after: { at: string | null; id: number },
  limit: number,
): Promise<Exported[]> {
  const { rows } = await pg.query<ExportedRow>(
    `select ${NOTE_COLUMNS},
       (select t.title from memory.topics t where t.space = n.space and t.slug = n.topic) as topic_title,
       to_char(date_trunc('milliseconds', n.updated_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as cursor_at
     from memory.notes n
     where n.space = 'local'
       and ($1::timestamptz is null or (date_trunc('milliseconds', n.updated_at), n.id) > ($1::timestamptz, $2::bigint))
     order by date_trunc('milliseconds', n.updated_at), n.id limit $3`,
    [after.at, after.id, limit],
  )
  return rows.map((row) => {
    const note = toNote(row)
    return {
      id: note.id,
      kind: note.kind,
      title: note.title,
      text: note.text,
      topic: note.topic,
      topicTitle: row.topic_title,
      project: note.project,
      importance: note.importance,
      at: note.at,
      origin: note.origin,
      supersededBy: note.supersededBy,
      updatedAt: row.cursor_at,
      sources: note.sources,
    }
  })
}

/** The ids of every note of this server's own: what a copy checks its notes against, to drop the deleted. */
export async function exportIds(pg: Pg): Promise<number[]> {
  const { rows } = await pg.query<{ id: string }>("select id from memory.notes where space = 'local' order by id")
  return rows.map((row) => Number(row.id))
}

/** Keeps notes copied from another server under its name: new ones added, changed ones replaced by their id there.
 * A note whose words changed loses its embedding, to be made again. */
export async function importNotes(pg: Pg, space: string, notes: Exported[]): Promise<void> {
  if (notes.length === 0) return
  await pg.transact(async (client) => {
    for (const note of notes) {
      if (note.topic !== null)
        await client.query(
          `insert into memory.topics (space, slug, title) values ($1, $2, $3)
           on conflict (space, slug) do update set title = excluded.title, updated_at = now()`,
          [space, note.topic, note.topicTitle ?? note.topic],
        )
      const { rows } = await client.query<{ id: string }>(
        `insert into memory.notes (space, remote_id, remote_superseded_by, kind, title, text, topic, project,
                                   importance, at, origin)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         on conflict (space, remote_id) where remote_id is not null do update set
           remote_superseded_by = excluded.remote_superseded_by, kind = excluded.kind, topic = excluded.topic,
           project = excluded.project, importance = excluded.importance, at = excluded.at, origin = excluded.origin,
           embedding = case when memory.notes.title = excluded.title and memory.notes.text = excluded.text
                            then memory.notes.embedding end,
           embedding_model = case when memory.notes.title = excluded.title and memory.notes.text = excluded.text
                                  then memory.notes.embedding_model end,
           title = excluded.title, text = excluded.text, updated_at = now()
         returning id`,
        [
          space,
          note.id,
          note.supersededBy,
          note.kind,
          note.title,
          note.text,
          note.topic,
          note.project,
          note.importance,
          note.at,
          note.origin,
        ],
      )
      const [row] = rows
      if (row === undefined) throw new Error('the insert returned no row')
      await client.query('delete from memory.note_sources where note = $1', [row.id])
      for (const s of note.sources)
        await client.query(
          `insert into memory.note_sources (note, source, ref, session, at) values ($1, $2, $3, $4, $5)
           on conflict do nothing`,
          [row.id, s.source, s.ref, s.session, s.at],
        )
    }
  })
}

/** After a copy: which copied note replaced which, by their ids here; and the copies of notes deleted there go. */
export async function settleSpace(pg: Pg, space: string, ids: number[]): Promise<number> {
  return pg.transact(async (client) => {
    const gone = await client.query(
      'delete from memory.notes where space = $1 and remote_id is not null and not (remote_id = any($2::bigint[]))',
      [space, ids],
    )
    await client.query(
      `update memory.notes n set superseded_by = (
         select m.id from memory.notes m where m.space = n.space and m.remote_id = n.remote_superseded_by)
       where n.space = $1 and n.remote_id is not null`,
      [space],
    )
    // A topic none of the space's notes names any more.
    await client.query(
      `delete from memory.topics t where t.space = $1
         and not exists (select 1 from memory.notes n where n.space = t.space and n.topic = t.slug)`,
      [space],
    )
    return gone.rowCount ?? 0
  })
}

/** How far another server has been copied, and how the last copy went. */
export interface RemoteState {
  name: string
  cursorAt: string | null
  cursorId: number
  syncedAt: string | null
  error: string | null
}

export async function remoteStates(pg: Pg): Promise<Map<string, RemoteState>> {
  const { rows } = await pg.query<{
    name: string
    cursor_at: string | null
    cursor_id: string
    synced_at: Date | null
    error: string | null
  }>(
    `select name, to_char(cursor_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as cursor_at, cursor_id,
            synced_at, error from memory.remotes`,
  )
  return new Map(
    rows.map((row) => [
      row.name,
      {
        name: row.name,
        cursorAt: row.cursor_at,
        cursorId: Number(row.cursor_id),
        syncedAt: row.synced_at === null ? null : row.synced_at.toISOString(),
        error: row.error,
      },
    ]),
  )
}

export async function putRemote(
  pg: Pg,
  state: { name: string; cursorAt: string | null; cursorId: number; error: string | null; synced: boolean },
): Promise<void> {
  await pg.query(
    `insert into memory.remotes (name, cursor_at, cursor_id, synced_at, error)
     values ($1, $2, $3, case when $5 then now() end, $4)
     on conflict (name) do update set cursor_at = excluded.cursor_at, cursor_id = excluded.cursor_id,
       synced_at = coalesce(excluded.synced_at, memory.remotes.synced_at), error = excluded.error`,
    [state.name, state.cursorAt, state.cursorId, state.error, state.synced],
  )
}
