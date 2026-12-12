// Embeddings from OpenRouter (POST /embeddings, OpenAI's shape): a note's words as a vector, so that a search finds
// a note that says the same in other words. The key never appears in a message or a log.

export interface EmbedOptions {
  apiKey: string
  model: string
  // Fewer dimensions than the model's own, for the models that take it (OpenAI's text-embedding-3 do).
  dimensions?: number | undefined
  // Only providers that keep no data and train on none.
  zdr: boolean
  url?: string
  fetch?: typeof globalThis.fetch
  timeoutMs?: number
}

export interface Embedded {
  vectors: number[][]
  // What OpenRouter says the request cost, in dollars; null when it does not say.
  cost: number | null
  tokens: number | null
}

export type Embedder = (texts: string[]) => Promise<Embedded>

const URL_DEFAULT = 'https://openrouter.ai/api/v1'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The name embeddings are kept under: the model, and the dimensions when they were asked for. Vectors of two names
 * are never compared. */
export const embeddingName = (model: string, dimensions?: number): string =>
  dimensions === undefined ? model : `${model}@${String(dimensions)}`

export function embedder(options: EmbedOptions): Embedder {
  const fetch = options.fetch ?? globalThis.fetch
  const url = `${options.url ?? URL_DEFAULT}/embeddings`
  return async (texts) => {
    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: options.model,
          input: texts,
          encoding_format: 'float',
          ...(options.dimensions !== undefined && { dimensions: options.dimensions }),
          ...(options.zdr && { provider: { zdr: true, data_collection: 'deny' } }),
        }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
      })
    } catch (err) {
      throw new Error(`the embeddings request failed: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      })
    }
    let body: unknown
    try {
      body = await response.json()
    } catch {
      throw new Error(`the embeddings request answered ${String(response.status)} and no JSON`)
    }
    if (!response.ok || !isRecord(body) || !Array.isArray(body.data)) {
      // OpenRouter's errors say what was wrong ({ error: { message } }) and hold no key.
      const said =
        isRecord(body) && isRecord(body.error) && typeof body.error.message === 'string' ? body.error.message : ''
      throw new Error(
        `the embeddings request answered ${String(response.status)}${said === '' ? '' : `: ${said.slice(0, 300)}`}`,
      )
    }
    const vectors: number[][] = []
    for (const item of body.data as unknown[]) {
      const index = isRecord(item) && typeof item.index === 'number' ? item.index : vectors.length
      const vector = isRecord(item) && Array.isArray(item.embedding) ? (item.embedding as unknown[]) : undefined
      if (vector === undefined || !vector.every((x): x is number => typeof x === 'number'))
        throw new Error('the embeddings answer holds something that is not a vector')
      vectors[index] = vector
    }
    let whole = vectors.length === texts.length
    for (let i = 0; i < texts.length; i++) whole &&= vectors[i] !== undefined
    if (!whole)
      throw new Error(`the embeddings answer holds ${String(vectors.length)} vectors for ${String(texts.length)} texts`)
    const usage = isRecord(body.usage) ? body.usage : {}
    return {
      vectors,
      cost: typeof usage.cost === 'number' ? usage.cost : null,
      tokens: typeof usage.total_tokens === 'number' ? usage.total_tokens : null,
    }
  }
}

/** How alike two vectors are, -1 to 1; 0 when either has no length or they differ in size. */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let aa = 0
  let bb = 0
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    dot += x * y
    aa += x * x
    bb += y * y
  }
  return aa === 0 || bb === 0 ? 0 : dot / Math.sqrt(aa * bb)
}
