// The order of a search, and the embeddings client against a made-up fetch.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { cosine, embedder, embeddingName } from '../embed.ts'
import { rank } from '../rank.ts'
import type { Candidate } from '../rank.ts'

const NOW = Date.parse('2026-12-12T12:00:00.000Z')
const note = (id: number, over: Partial<Candidate> = {}): [number, Candidate] => [
  id,
  { id, importance: 2, project: null, at: '2026-06-01T00:00:00.000Z', ...over },
]

test('a note in both lists comes before one in a single list; importance and the project move a note up', () => {
  const notes = new Map([note(1), note(2), note(3)])
  assert.deepEqual(
    rank([1, 2], [2, 3], notes, { now: NOW }).map((r) => r.id),
    [2, 1, 3],
  )
  const weighted = new Map([note(1), note(2, { importance: 3 }), note(3, { project: 'argus' })])
  assert.deepEqual(
    rank([1, 2, 3], [], weighted, { now: NOW, project: 'argus' }).map((r) => r.id),
    [3, 2, 1],
  )
  const [best] = rank([1], [1], new Map([note(1)]), { now: NOW })
  assert.ok(best !== undefined && best.score > 0.99 && best.score <= 1)
  assert.deepEqual(rank([9], [], notes, { now: NOW }), [], 'a note that is not there is left out')
})

test('cosine', () => {
  assert.equal(cosine([1, 0], [1, 0]), 1)
  assert.equal(cosine([1, 0], [0, 1]), 0)
  assert.equal(cosine([1, 0], [1, 0, 0]), 0)
  assert.equal(cosine([0, 0], [1, 0]), 0)
})

test('the embedder asks OpenRouter as its settings say and reads the vectors and the cost', async () => {
  const seen: { url: string; headers: Headers; body: unknown }[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      headers: new Headers(init?.headers),
      body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as unknown,
    })
    return Response.json({
      data: [
        { index: 1, embedding: [0, 1] },
        { index: 0, embedding: [1, 0] },
      ],
      usage: { total_tokens: 12, cost: 0.00001 },
    })
  }) as typeof globalThis.fetch
  const embed = embedder({ apiKey: 'the-key', model: 'openai/text-embedding-3-small', dimensions: 2, zdr: true, fetch })
  assert.deepEqual(await embed(['a', 'b']), {
    vectors: [
      [1, 0],
      [0, 1],
    ],
    cost: 0.00001,
    tokens: 12,
  })
  assert.equal(seen[0]?.url, 'https://openrouter.ai/api/v1/embeddings')
  assert.equal(seen[0].headers.get('authorization'), 'Bearer the-key')
  assert.deepEqual(seen[0].body, {
    model: 'openai/text-embedding-3-small',
    input: ['a', 'b'],
    encoding_format: 'float',
    dimensions: 2,
    provider: { zdr: true, data_collection: 'deny' },
  })
  assert.equal(embeddingName('m', 2), 'm@2')
  assert.equal(embeddingName('m'), 'm')
})

test("the embedder's failure says OpenRouter's words and never the key", async () => {
  const fetch = (async () =>
    Response.json(
      { error: { message: 'No endpoints found matching your data policy' } },
      { status: 404 },
    )) as typeof globalThis.fetch
  const embed = embedder({ apiKey: 'the-key', model: 'm', zdr: true, fetch })
  await assert.rejects(embed(['a']), (err: Error) => {
    assert.match(err.message, /answered 404: No endpoints found/)
    assert.doesNotMatch(err.message, /the-key/)
    return true
  })
  const short = (async () => Response.json({ data: [{ index: 0, embedding: [1] }] })) as typeof globalThis.fetch
  await assert.rejects(
    embedder({ apiKey: 'k', model: 'm', zdr: false, fetch: short })(['a', 'b']),
    /1 vectors for 2 texts/,
  )
})
