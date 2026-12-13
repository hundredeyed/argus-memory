# argus-memory

The `memory` module of [Argus](https://github.com/hundredeyed/argus), a tiny server for AI, built like vim. Version
0.2.2; it works with Argus ^0.2.1, needs Postgres and the modules `journal` ^0.2.3 and `agents` ^0.3.3.

The memory of what was discussed with agents. The journal keeps every prompt and answer; this module keeps what they
come to: notes that stand alone (a decision, a fact, how something is done, a problem and its fix, a preference, a
plan), under topics, each with the journal entries it came from. An agent of the operator's own subscription, started
in a role of the `agents` module, reads the journal a stretch at a time and writes the notes through the module's
routes. A note is found by meaning (embeddings from OpenRouter, of the notes only) and by its words
(`GET /api/memory/search`), and any agent given the right may search. A server can also keep a read-only copy of other servers' memories
(`remotes`), each in a space of its name, so that one search covers them all.

## Install

```sh
argus install hundredeyed/argus-memory
argus restart
```

Postgres must be enabled in the config. For the search by meaning, give the server's process `OPENROUTER_API_KEY` or
set `openrouterApiKey`; without it notes are found by their words. The digesting agent is Claude Code's Haiku by
default: change the role `dreaming` of the `agents` module for another. `argus skill memory` describes every
endpoint; [MODULE.md](MODULE.md) describes the module in full.

## Develop

A module is developed inside the Argus core, where `argus install` puts it:

```sh
git clone git@github.com:hundredeyed/argus.git && cd argus && npm install
node cli/src/main.ts install hundredeyed/argus-memory
cd modules/memory && git switch main       # install checks out a release; work on main
```

In `modules/memory/`, with the core's tools: `npm run verify` (format, lint, types: the core's rules), `npm test`
(the Docker stores of the core, `docker compose up -d --wait` there), and from the core's folder
`node cli/src/main.ts check memory` for the module contract. The tests start no agent and reach no embeddings
service but a made-up one on this machine.
