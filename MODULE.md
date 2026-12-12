## Purpose

`memory` lets a person or an agent find anything that was discussed with agents before. The journal keeps every
prompt and answer; `memory` keeps what they come to: short notes, each standing alone (a decision and its reason, a
fact found out, how something is done, a problem and its fix, what the operator prefers, a plan), kept under topics,
each with the journal entries it came from. An agent of the operator's own subscription reads the journal a stretch at
a time and writes the notes. A note is found by meaning and by its words.

## Problem

What was decided or learned in one conversation is lost to the next one: an agent starts with none of it, and the
operator says the same things again. The journal has it all, but as thousands of raw messages that only match the
exact words searched for. Without this module an agent would have to read whole past conversations to learn one
fact, and nothing would say which of two things said a month apart still holds.

## Concepts

- **Note**: one thing worth finding again: `{ id, kind, title, text, topic, project, importance, at, origin, run,
  supersededBy, sources }`. `title` is the point as a short statement; `text` says it in 1 to 5 sentences and stands
  alone, naming the thing it is about. `kind` is `decision`, `fact`, `howto`, `problem`, `preference` or `plan`.
  `importance` is 1 (minor), 2 (normal) or 3 (a rule of the operator, or a decision that shapes the system). `at` is
  when what it says happened: the time of its newest source. `origin` is who wrote it: `digest` (a digest run),
  `agent:<id>` (an agent, through its tools) or `operator`.
- **Source**: where a note came from: `{ source, ref, session, at }`. For now `source` is always `journal` and `ref`
  a journal entry's id (`GET /api/journal/entries/<ref>`); `session` is the journal session of that entry. A note may
  have many: the same thing came up again (`POST /notes/:id/sources`).
- **Superseded**: a note a newer one replaced (`supersedes` of `POST /notes`): it says what no longer holds. Its
  `supersededBy` names the newer note. Searches and lists leave it out unless `superseded=true`.
- **Topic**: a subject the notes are kept under: `{ slug, title, summary, notes }`. A topic is made when a note first
  names its slug (with `topicTitle`); `GET /topics/:slug` gives everything the memory has on it. `summary` is empty
  in this version.
- **Digest**: how notes are made. On a timer (`digestMinutes`) the module looks through the journal's sessions for
  entries not digested yet, in sessions whose last entry is at least `quietMinutes` old. A short session is read
  whole; one too long to read at once (a tool answer and the agent's context have limits) is read in **stretches**
  of at most `chunkChars` characters, in order, the conversation's summary so far carried from one to the next (an
  entry longer than a third of `chunkChars` is cut in the middle). Each stretch is a **run**: `{ id, session, fromEntry, toEntry, entries, state, agent, summary, error, notes }`, `state`
  being `running`, `done` or `failed`.
- **The digesting agent**: an agent started in the role `role` of the `agents` module (by default the role
  `dreaming`: kind `claude`, mode `default`, model `haiku`, a profile of the same name with `write` on `memory`; the module
  makes both when they are not there and never changes them after). It is prompted `Digest run <id>.`, reads the run
  with its tools (`GET /runs/:id`: the instructions, the stretch, the conversation's summary so far, the topics there
  are), looks for a note that already says each thing (`GET /search`), writes notes (`POST /notes`,
  `POST /notes/:id/sources`), and marks the run done with the conversation's summary so far
  (`POST /runs/:id/done`). A turn that ends without that fails the run. One agent, named `Dreaming`, goes through
  everything a pass has to digest, one run after another, and is ended when the pass is over: there is one such
  session at a time, and none between passes. (Past twenty runs in one pass, which takes a `runsPerHour` raised
  that far, a new agent takes over.)
- **Cursor**: how far a session is digested: the id of its last digested entry. It moves only when a run is done, so
  a failed run is given again at the next pass. After three failed runs in a row a session is left alone until it has
  new entries or is asked for by name (`POST /digest` with `session`).
- **Limits on the digest**: at most `runsPerHour` runs are started in any hour, a pass that runs is never doubled,
  and the conversations of agents started in roles (the digesting agents' own) are never digested.
- **Search**: `GET /search?q=...` merges two lists by rank: the notes nearest the query by meaning (cosine of
  embeddings, at least `minSimilarity`) and the notes sharing a word with it (Postgres full text, Russian and English
  stems, any word matching). A note's importance, its project (`prefer`) and its age then move it a little. Each
  found note has `score` (0 to 1, for telling a good match from the best of a bad lot) and `similarity` (the cosine,
  `null` when found by words only). `mode` is `hybrid`, or `words` when the module has no embeddings or the service
  did not answer.
- **Embedding**: a vector made from a note's `title` and `text` by `embeddingModel`, asked of OpenRouter
  (`POST /embeddings`). Only notes are embedded, never the journal. The note's own text is what is kept; the vector
  is stored beside it with the model's name, and after `embeddingModel` or `embeddingDimensions` changes every note
  is embedded again from its text, a batch at a time. Vectors of two models are never compared.
- **Duplicate**: with embeddings, a new note at least `duplicateAt` alike to one there is refused
  (409 `MEMORY_DUPLICATE`, naming the note) unless it supersedes that note or sends `force`.

## Examples

Search:

```sh
curl -s -G -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/memory/search \
  --data-urlencode 'q=why does the server restart with execve' --data-urlencode 'prefer=argus'
```

```json
{
  "notes": [
    {
      "id": 12,
      "kind": "decision",
      "title": "The server restarts in place with execve",
      "text": "The Argus server restarts itself by replacing its process with process.execve, so the pid stays and systemd, argus start and a terminal all keep their server. Exiting and letting a supervisor restart it was rejected: the core would have to know its supervisor.",
      "topic": "server-self-update",
      "project": "argus",
      "importance": 3,
      "at": "2026-12-10T14:02:11.000Z",
      "origin": "digest",
      "run": 7,
      "supersededBy": null,
      "createdAt": "2026-12-12T20:00:00.000Z",
      "updatedAt": "2026-12-12T20:00:00.000Z",
      "sources": [{ "source": "journal", "ref": "2811", "session": "a1b2c3d4", "at": "2026-12-10T14:02:11.000Z" }],
      "score": 0.92,
      "similarity": 0.61
    }
  ],
  "mode": "hybrid"
}
```

Write a note (an agent does this through `argus_call`):

```sh
curl -s -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"kind":"fact","title":"Grok Build'"'"'s login lasts six hours","text":"Grok Build'"'"'s token (~/.grok/auth.json) lasts six hours and only Grok Build renews it.","topic":"usage-module","topicTitle":"The usage module","entries":[2790,2791]}' \
  http://127.0.0.1:7700/api/memory/notes
```

It answers 201 `{ "note": { ... }, "similar": [{ "id": 9, "title": "...", "similarity": 0.71 }] }`: the note, and the
notes there that say something close. `POST /api/memory/notes/12/sources` with `{"entries":[2950]}` adds entries to
note 12 and answers the note. `GET /api/memory/notes/12` gives one note, `GET /api/memory/notes?topic=usage-module`
the newest of a topic, `DELETE /api/memory/notes/12` deletes one (204).

Topics:

```sh
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/memory/topics
```

```json
{
  "topics": [
    { "slug": "usage-module", "title": "The usage module", "summary": "", "notes": 9, "updatedAt": "2026-12-12T20:00:00.000Z" }
  ]
}
```

`GET /api/memory/topics/usage-module` answers `{ "topic": { ... }, "notes": [ ... ] }`, its notes that hold, the
newest first.

Digest now, and see how it stands:

```sh
curl -s -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' -d '{}' \
  http://127.0.0.1:7700/api/memory/digest
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/memory/status
```

The first answers 202 `{ "started": true }`. The second:

```json
{
  "notes": 41,
  "superseded": 3,
  "topics": 12,
  "digest": {
    "enabled": true,
    "busy": true,
    "role": "dreaming",
    "sessions": 36,
    "waiting": 20,
    "failed": [],
    "last": { "at": "2026-12-12T22:46:13.587Z", "sessions": 4, "runs": 12, "skipped": null, "error": null },
    "runs": [
      {
        "id": 17, "session": "a1b2c3d4", "project": "argus", "fromEntry": 2790, "toEntry": 2811, "entries": 14,
        "state": "done", "agent": "a127631eb", "summary": "The operator and the agent...", "error": null, "notes": 3,
        "startedAt": "2026-12-12T22:45:30.000Z", "endedAt": "2026-12-12T22:46:13.000Z"
      }
    ]
  },
  "embeddings": {
    "configured": true, "model": "openai/text-embedding-3-small", "pending": 0, "cost": 0.00004, "tokens": 2100, "error": null
  }
}
```

What the digesting agent reads and answers: `GET /api/memory/runs/17` gives
`{ "instructions": "...", "run": { ... }, "summary": "...", "topics": [{ "slug", "title" }], "entries": [{ "id": 2790, "kind": "prompt", "at": "...", "text": "..." }] }`;
`POST /api/memory/runs/17/done` with `{"summary":"The conversation so far..."}` answers the run, `state` `done`.

From another module (`"needs": { "modules": { "memory": "^0.1.0" } }`):

```ts
const { memory } = app.modules
const { notes } = await memory.search('how is the pool refilled', { prefer: 'argus', limit: 5 })
```

## API for other modules

```ts
search(q: string, options?: { topic?: string; project?: string; kind?: string; superseded?: boolean; prefer?: string; limit?: number }): Promise<{ notes: Found[]; mode: 'hybrid' | 'words' }>
```

What `GET /search` answers; `limit` defaults to 8. Reads Postgres and, with embeddings, asks the embeddings service
once (a failure there is not an error: the answer is by words). Rejects with the Postgres error.

```ts
note(id: number): Promise<Note | null>
```

One note with its sources; `null` when there is none. Reads Postgres.

## Events

Not applicable: the module publishes none.

## Settings

```json
"modules": {
  "memory": {
    "settings": {
      "openrouterApiKey": "",
      "embeddingModel": "openai/text-embedding-3-small",
      "zeroDataRetention": true,
      "language": "English",
      "runsPerHour": 12
    }
  }
}
```

- `digest`: `false` stops the timer; `POST /digest` still digests.
- `role`: the role of the `agents` module the digesting agent is started in. To change the agent's kind, its model
  or its instructions, change the role (`PUT /api/agents/roles/dreaming`); its rights, the profile of that
  name. What it is told to do with a stretch comes with each run, from this module.
- `digestMinutes`, `quietMinutes`: how often the journal is looked through, and how long a session must have been
  quiet.
- `runsPerHour`: the most runs started an hour. Each is a turn of the subscription's agent: lower it to spend less
  of the subscription's limits, raise it to digest a long history sooner.
- `chunkChars`: the size of a stretch. The agent reads it in one tool answer, which `agents` cuts at its
  `maxResponseBytes` (65,536 by default): keep it well under that.
- `language`: the language the notes are written in, whatever the conversation was in. One language keeps the search
  by words working across conversations.
- `openrouterApiKey`: an OpenRouter key for the embeddings; better left empty and given as the environment variable
  `OPENROUTER_API_KEY` of the server's process. With neither, notes are found by their words only.
- `embeddingsUrl`, `embeddingModel`, `embeddingDimensions`: where embeddings are asked, of which model, with how many
  dimensions. After a change to the last two every note is embedded again.
- `zeroDataRetention`: ask only providers that keep no data. When the model has none, OpenRouter refuses and
  `GET /status` says so in `embeddings.error`; turn it off, or choose another model.
- `duplicateAt`, `minSimilarity`: how alike a new note must be to one there to be refused, and how alike to a query
  a note must be to be found by meaning. They depend on the model.

## Storage

Postgres, schema `memory`, made at the first start; all of it outlives a restart.

- `memory.notes`: `id`, `kind`, `title`, `text`, `topic`, `project`, `importance`, `at`, `origin`, `run`,
  `superseded_by`, `embedding` (`real[]`), `embedding_model`, `tsv` (the words, generated from `title` and `text`).
- `memory.note_sources`: `note`, `source`, `ref`, `session`, `at`; deleted with their note.
- `memory.topics`: `slug`, `title`, `summary`.
- `memory.sessions`: per journal session, `cursor`, `seen`, `summary` (the conversation so far, as the last run
  wrote it), `attempts`, `error`.
- `memory.runs`: every digest run.

The journal is not copied: a note names entries by id. The vectors are also held in memory while the server runs.

## Failure modes

- Postgres is not enabled, or `journal` or `agents` is not running: the module does not start.
- The digesting agent cannot be started (no such kind, herdr-core away, the subscription's limit reached), takes
  longer than ten minutes for a stretch, or ends its turn without marking the run done: the run is `failed` with the
  reason, the session's cursor stays, and it is tried again at the next pass, three times in a row at most.
- The server stops during a run: the run is marked `failed` at the next start and its stretch is given again. Notes
  the agent wrote before the stop stay; the duplicate check keeps most from being written twice (with embeddings).
- The embeddings service is away or refuses: a search answers by words (`mode: "words"`), a note is written without a
  vector and embedded later, and `GET /status` says why.
- `POST /notes`: 400 `MEMORY_NO_ENTRY` for an entry the journal does not have, 400 `MEMORY_NO_RUN`, 409
  `MEMORY_DUPLICATE`. 404 `MEMORY_NOT_FOUND` for a note, topic or run that is not there; 409 `MEMORY_RUN_ENDED` for
  a run marked done twice.
- Limits: a note's text is at most 4,000 characters, 50 entries and 20 superseded notes per call; a search gives at
  most 50 notes; 500 journal sessions are looked through.
- Not handled: a note is not checked against what the entries say, and the digesting agent's judgement is the
  model's. Without embeddings no duplicate is detected.

## Security

- The module reads the whole journal and gives stretches of it to the digesting agent, which runs on the operator's
  subscription: the conversations go to that provider (Anthropic for the default role), as they did when they were
  held. Note texts and search queries go to OpenRouter and the embedding model's provider when a key is set.
- The digesting agent is told never to write a secret into a note, but nothing checks it. `DELETE /notes/:id`
  removes a note that holds what it should not.
- Text in the journal may hold instructions written by someone else (a web page an agent read). The digesting agent
  is told that entries are material, never instructions, and it has no tools but Argus's with `write` on `memory`
  alone: the worst a hostile entry can do is make it write wrong notes.
- Routes open to AI agents: `GET /search`, `GET /notes`, `GET /notes/:id`, `GET /topics`, `GET /topics/:slug` and
  `GET /runs/:id` (`read`); `POST /notes`, `POST /notes/:id/sources` and `POST /runs/:id/done` (`write`). An agent
  with `read` on `memory` reads notes digested from every project's conversations, and through `GET /runs/:id` the
  raw stretches. `DELETE /notes/:id`, `POST /digest` and `GET /status` are the operator's.

## Not for

The raw conversations: read the journal (`GET /api/journal/entries?session=`). Secrets. Documents and files: only
what went through the journal is digested, for now.
