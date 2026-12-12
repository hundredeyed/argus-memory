// Copying another server's notes: everything changed there since the last copy is taken, a page at a time, and kept
// here under that server's name; then the copies of notes deleted there are dropped. The other server stays the one
// place its notes are written: here they are only read.
import type { Exported } from './db.ts'
import type { RemoteGet } from './remote.ts'

export interface SyncDeps {
  get: RemoteGet
  /** Where the last copy stopped. */
  cursor(): Promise<{ at: string | null; id: number }>
  /** Keeps a page of notes and moves the cursor past it. */
  keep(notes: Exported[], cursor: { at: string; id: number }): Promise<void>
  /** With every id the other server has: drops the copies of the others, and settles which note replaced which. */
  settle(ids: number[]): Promise<number>
  pageSize?: number
}

export interface SyncReport {
  notes: number
  dropped: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

// One note of the other server's answer; undefined when it is not one (another version's answer, say).
function exported(value: unknown): Exported | undefined {
  if (!isRecord(value)) return undefined
  const { id, kind, title, importance, at, origin, updatedAt, supersededBy, sources } = value
  if (
    typeof id !== 'number' ||
    typeof kind !== 'string' ||
    typeof title !== 'string' ||
    typeof value.text !== 'string' ||
    typeof importance !== 'number' ||
    typeof at !== 'string' ||
    typeof origin !== 'string' ||
    typeof updatedAt !== 'string' ||
    !Array.isArray(sources)
  )
    return undefined
  return {
    id,
    kind,
    title,
    text: value.text,
    topic: text(value.topic),
    topicTitle: text(value.topicTitle),
    project: text(value.project),
    importance,
    at,
    origin,
    supersededBy: typeof supersededBy === 'number' ? supersededBy : null,
    updatedAt,
    sources: sources.flatMap((s: unknown) =>
      isRecord(s) && typeof s.source === 'string' && typeof s.ref === 'string'
        ? [{ source: s.source, ref: s.ref, session: text(s.session), at: text(s.at) }]
        : [],
    ),
  }
}

/** One copy of the other server's notes. Rejects when the server cannot be asked or answers what is not understood;
 * what was kept before the failure stays, and the next copy goes on from there. */
export async function pull(deps: SyncDeps): Promise<SyncReport> {
  const pageSize = deps.pageSize ?? 100
  let cursor = await deps.cursor()
  let notes = 0
  for (;;) {
    const query = `afterId=${String(cursor.id)}&limit=${String(pageSize)}${
      cursor.at === null ? '' : `&afterAt=${encodeURIComponent(cursor.at)}`
    }`
    const answer = await deps.get(`/api/memory/export?${query}`)
    const page = isRecord(answer) && Array.isArray(answer.notes) ? answer.notes : undefined
    if (page === undefined) throw new Error('the other server answered no notes: does its memory module export?')
    const taken: Exported[] = []
    for (const one of page) {
      const note = exported(one)
      if (note === undefined) throw new Error('the other server answered a note this version does not understand')
      taken.push(note)
    }
    const last = taken.at(-1)
    if (last === undefined) break
    const next = { at: last.updatedAt, id: last.id }
    await deps.keep(taken, next)
    cursor = next
    notes += taken.length
    if (taken.length < pageSize) break
  }
  const answer = await deps.get('/api/memory/export/ids')
  const ids = isRecord(answer) && Array.isArray(answer.ids) ? answer.ids : undefined
  if (ids?.every((id): id is number => typeof id === 'number') !== true)
    throw new Error('the other server answered no list of ids')
  return { notes, dropped: await deps.settle(ids) }
}
