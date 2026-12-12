// How a search orders what it found: two lists (the notes nearest by meaning, the notes that share words) merged by
// rank, then what the note is (its importance, its project, its age) moves it a little.

export interface Ranked {
  id: number
  // 0 to 1, the best 1: how well the note fits the query, for telling a good match from the best of a bad lot.
  score: number
}

export interface Candidate {
  id: number
  importance: number
  project: string | null
  at: string
}

const RRF_K = 60
const DAY_MS = 86_400_000

/** Reciprocal rank fusion of the two lists (ids, the best first), with each note's own weight. */
export function rank(
  byMeaning: number[],
  byWords: number[],
  notes: Map<number, Candidate>,
  options: { project?: string | undefined; now: number },
): Ranked[] {
  const sum = new Map<number, number>()
  for (const list of [byMeaning, byWords])
    list.forEach((id, index) => {
      sum.set(id, (sum.get(id) ?? 0) + 1 / (RRF_K + index + 1))
    })
  // The most a note can get: the first place in both lists.
  const top = 2 / (RRF_K + 1)
  const ranked: Ranked[] = []
  for (const [id, fused] of sum) {
    const note = notes.get(id)
    if (note === undefined) continue
    const importance = note.importance >= 3 ? 1.15 : note.importance <= 1 ? 0.9 : 1
    const project = options.project !== undefined && note.project === options.project ? 1.2 : 1
    const ageDays = Math.max(0, (options.now - Date.parse(note.at)) / DAY_MS)
    const fresh = 1 + 0.1 * Math.exp(-ageDays / 90)
    ranked.push({ id, score: Math.min(1, (fused / top) * importance * project * fresh) })
  }
  return ranked.toSorted((a, b) => b.score - a.score || b.id - a.id)
}
