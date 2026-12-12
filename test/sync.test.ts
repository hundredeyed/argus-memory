// Copying another server's notes, against a made-up server: the pages asked for, the cursor, and what an answer that
// is not understood does. And the ssh transport, against a made-up ssh.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { Exported } from '../db.ts'
import { sshRemote } from '../remote.ts'
import type { Ran } from '../remote.ts'
import { pull } from '../sync.ts'

const note = (id: number, updatedAt: string, over: Partial<Exported> = {}): Exported => ({
  id,
  kind: 'fact',
  title: `note ${String(id)}`,
  text: 'Something worth keeping.',
  topic: 'things',
  topicTitle: 'Things',
  project: 'work',
  importance: 2,
  at: '2026-12-12T10:00:00.000Z',
  origin: 'digest',
  supersededBy: null,
  updatedAt,
  sources: [{ source: 'journal', ref: String(id * 10), session: 's1', at: '2026-12-12T10:00:00.000Z' }],
  ...over,
})

// A server with these notes, answering the two export routes as the module does.
function server(notes: Exported[]) {
  const asked: string[] = []
  const get = async (path: string): Promise<unknown> => {
    asked.push(path)
    const url = new URL(path, 'http://x')
    if (url.pathname === '/api/memory/export/ids') return { ids: notes.map((n) => n.id) }
    const afterAt = url.searchParams.get('afterAt')
    const afterId = Number(url.searchParams.get('afterId'))
    const limit = Number(url.searchParams.get('limit'))
    const sorted = notes.toSorted((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id - b.id)
    const rest = sorted.filter(
      (n) => afterAt === null || n.updatedAt > afterAt || (n.updatedAt === afterAt && n.id > afterId),
    )
    return { notes: rest.slice(0, limit) }
  }
  return { get, asked }
}

function keeper(start: { at: string | null; id: number } = { at: null, id: 0 }) {
  const kept: Exported[] = []
  let cursor = start
  let settled: number[] | undefined
  return {
    kept,
    cursor: () => cursor,
    settled: () => settled,
    deps: {
      cursor: async () => cursor,
      keep: async (notes: Exported[], to: { at: string; id: number }) => {
        kept.push(...notes)
        cursor = to
      },
      settle: async (ids: number[]) => {
        settled = ids
        return 1
      },
    },
  }
}

test('a first copy takes every note, a page at a time, then checks the ids; the next takes only what changed', async () => {
  const notes = [
    note(1, '2026-12-12T10:00:00.000Z'),
    note(2, '2026-12-12T10:00:00.000Z'),
    note(3, '2026-12-12T11:00:00.000Z'),
  ]
  const remote = server(notes)
  const k = keeper()
  assert.deepEqual(await pull({ get: remote.get, ...k.deps, pageSize: 2 }), { notes: 3, dropped: 1 })
  assert.deepEqual(
    k.kept.map((n) => n.id),
    [1, 2, 3],
  )
  assert.deepEqual(k.cursor(), { at: '2026-12-12T11:00:00.000Z', id: 3 })
  assert.deepEqual(k.settled(), [1, 2, 3])
  assert.deepEqual(remote.asked, [
    '/api/memory/export?afterId=0&limit=2',
    '/api/memory/export?afterId=2&limit=2&afterAt=2026-12-12T10%3A00%3A00.000Z',
    '/api/memory/export/ids',
  ])

  // Note 2 is superseded by a new note 4: both come, nothing else.
  notes[1] = note(2, '2026-12-12T12:00:00.000Z', { supersededBy: 4 })
  notes.push(note(4, '2026-12-12T12:00:00.000Z'))
  const again = keeper(k.cursor())
  assert.deepEqual(await pull({ get: remote.get, ...again.deps, pageSize: 2 }), { notes: 2, dropped: 1 })
  assert.deepEqual(
    again.kept.map((n) => [n.id, n.supersededBy]),
    [
      [2, 4],
      [4, null],
    ],
  )
})

test('an answer that is not understood fails the copy and keeps nothing of that page', async () => {
  const k = keeper()
  await assert.rejects(pull({ get: async () => ({ nope: true }), ...k.deps }), /answered no notes/)
  await assert.rejects(pull({ get: async () => ({ notes: [{ id: 'x' }] }), ...k.deps }), /does not understand/)
  assert.deepEqual(k.kept, [])
  assert.equal(k.settled(), undefined)
})

test('the ssh transport asks with curl on the other machine and reads the status after the body', async () => {
  const ran: { args: string[]; script: string }[] = []
  const answer = (out: Ran) => async (args: string[], script: string) => {
    ran.push({ args, script })
    return out
  }
  const get = sshRemote(
    'root@10.0.0.5',
    'http://127.0.0.1:7700',
    answer({ code: 0, stdout: '{"ids":[1]}\n200', stderr: '' }),
  )
  assert.deepEqual(await get('/api/memory/export/ids'), { ids: [1] })
  assert.deepEqual(ran[0]?.args, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'root@10.0.0.5', 'sh', '-s'])
  assert.match(
    ran[0].script,
    /"Authorization: Bearer \$\(argus token\)" 'http:\/\/127\.0\.0\.1:7700\/api\/memory\/export\/ids'/,
  )

  const refused = sshRemote(
    'work',
    'http://127.0.0.1:7700',
    answer({ code: 0, stdout: '{"message":"no such route"}\n404', stderr: '' }),
  )
  await assert.rejects(refused('/api/memory/export'), /answered 404: no such route/)
  const down = sshRemote(
    'work',
    'http://127.0.0.1:7700',
    answer({ code: 255, stdout: '', stderr: 'ssh: connect timed out\n' }),
  )
  await assert.rejects(down('/api/memory/export'), /ssh work failed \(255\): ssh: connect timed out/)

  // Nothing that a shell would read as its own reaches the script.
  await assert.rejects(get("/api/memory/export?x='; rm -rf /"), /not one this module asks for/)
  await assert.rejects(get('/api/journal/entries'), /not one this module asks for/)
  assert.throws(() => sshRemote('-oProxyCommand=evil', 'http://127.0.0.1:7700'), /not an ssh target/)
  assert.throws(() => sshRemote('work', 'http://127.0.0.1:7700/$(x)'), /not a server address/)
})
