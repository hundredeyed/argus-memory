# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

This is the `memory` module of Argus, in a repository of its own. It is developed inside the Argus core
(`hundredeyed/argus`), as `modules/memory/` there, and follows the core's CLAUDE.md: its language rules, code style,
Fastify conventions and the module contract (`docs/module-contract.md` there). The core's tools check it:
`npm run verify` and `npm test` here (see README.md). `MODULE.md` is written with the core's `argus-module-docs`
skill. A release is a tag `v<version>` matching `package.json`.

## Notes

- The operator's decisions (2026-12-12): the journal is not embedded, only what is digested from it; the digesting runs on the subscription, through an agent started in a role of `agents` (not a paid chat API); embeddings come from OpenRouter with an OpenAI model, with zero data retention asked; every note's own text is kept so the embedding model can change; all of it is settings. Outside sources (an Obsidian vault, the operator's work meetings) are wanted later: `note_sources.source` is there for that, do not tie notes to journal ids alone. An advisor module (it watches sessions and hands an agent what the memory has on its task) comes after this one and uses `search()`. Topic summaries (`topics.summary`) are not written yet.
- `digest.ts` is the bookkeeping (which sessions, which stretch, cursors, failures), with everything it touches passed in; `index.ts` wires it to `journal`, `agents` and `db.ts`. The agent does the work through the routes: the prompt is only `Digest run <id>.`, and `GET /runs/:id` answers the instructions with the stretch. So the instructions are this version's whatever the role says, the journal (which records the digesting agents' conversations too) holds two short entries per run instead of a copy of the stretch, and a tool answer, unlike a prompt, is not recorded. The role's own instructions only say it is a service agent.
- Tried live on 2026-12-12 (an hc session and a database of their own): Claude Haiku read the run, searched before each note, wrote three notes with the right entries and topics, and marked the run done, in 45 s and 10 tool calls. Its permission requests are answered by the worker of `agents` (Argus's tools allowed, others refused).
- The operator wanted one agent session doing a whole pass, named `dreaming` (a sleeping mind filing its day): the pass keeps one worker across sessions and replaces it only after `runsPerAgent` runs (6, in `index.ts`), because every stretch stays in its context. An earlier version started an agent per journal session.
- The sessions of service agents are left out by `agents.serviceAgents()`; without that the digester would digest its own conversations for ever.
- oxlint's `no-async-endpoint-handlers` takes `async (request) => {...}` with one parameter for an Express handler: the handlers here call a named function instead (`noteOf`, `taskOf`, ...), and refuse with `refuse()`, which throws an error with `statusCode` and `code`.
- The words search ORs the stems (`plainto_tsquery` with `&` replaced by `|`), in Russian and English: a question shares only some words with its answer. Vectors are `real[]` compared in memory (`allVectors`); pgvector would need another Postgres image in the core and on every server, and is not worth it below tens of thousands of notes.
- Not tried against the real OpenRouter yet (no key on the machine at the time): whether `provider.zdr` leaves a provider for `openai/text-embedding-3-small`. A refusal shows in `GET /status`.
- Tests: `test/digest.test.ts` and `test/rank.test.ts` need nothing; `test/memory.test.ts` runs the module with `journal`, `agents` and `terminals` (no herdr-core) against the Docker Postgres, which the operator's server may share: every row has a project, topic, session or role name of the test's own and is deleted after. No test starts an agent.
