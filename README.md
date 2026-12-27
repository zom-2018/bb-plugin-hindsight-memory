# Hindsight Memory for bb

A BB plugin that gives agents access to a shared
[Hindsight](https://github.com/vectorize-io/hindsight) memory bank over the
Hindsight HTTP API. Any harness or machine with the same `apiUrl` and `bankId`
reads and writes the same memory.

## Requirements

- bb 0.50 or newer.
- A Hindsight server (API v1.3 or newer) that the machine running bb can reach.
  The plugin does not start one.
- Retain and reflect send text to the LLM providers that your Hindsight server
  uses. See Safety.

## Install

```sh
bb plugin install git:https://github.com/zom-2018/bb-plugin-hindsight-memory.git@^0.6.0
bb plugin config hindsight-memory set apiUrl http://127.0.0.1:8888
bb plugin config hindsight-memory set bankId my-bank
```

Writing, reflect and all automatic modes are off until you switch them on.
Reload the plugin after changing `allowRetain` or `enableReflect`.

## Tools

| Tool | Endpoint | Enabled by |
|---|---|---|
| `hindsight_recall` | `POST /v1/default/banks/{bank}/memories/recall` | always |
| `hindsight_reflect` | `POST /v1/default/banks/{bank}/reflect` | `enableReflect` |
| `hindsight_retain` | `POST /v1/default/banks/{bank}/memories` | `allowRetain` |

Which tools exist is fixed when the plugin loads: reload it after changing `allowRetain` or `enableReflect`. The other settings, including both auto switches, apply at once.

## How agents use it

bb has no hook that adds text to a turn, so the plugin adds a thread
instruction instead (`bb.agents.configure`): recall once at the start of a task,
treat results as notes, and use reflect or retain only when enabled. Whether the
agent follows it is up to the model.

## Provenance

Every retained item (the tool and auto-retain) carries the origin in Hindsight
`metadata` and uses the `shared` observation scope:

| Key | Value | Source |
|---|---|---|
| `harness` | provider id, for example `pi-bolt`, `claude-code`; `unknown` if the thread was not seen | `configure`, dispatch hook, finished thread |
| `machine` | name of the host the thread runs on (not the plugin's own host) | `configure`, dispatch hook |
| `project_id` | bb project id | tool call, dispatch hook |
| `thread_id` | bb thread id | tool call, finished thread |
| `model`, `reasoning` | model and reasoning level of the turn; the session model if the turn names none | dispatch hook or queued row |

Keys bb did not report are left out. Auto-retain freezes the values when the
turn starts, so a steer with another model does not change them. Tags stay
`source:bb` and `auto`: an extra tag per thread would split Hindsight's
consolidation into one scope per tag set, and `shared` keeps one pool.

Auto-retain and the `hindsight_retain` tool also send `strategy: "conversation"`:
Hindsight extracts the text with the bank's `conversation` retain strategy when
the bank defines one, and with the bank's defaults otherwise.

Hindsight keeps `metadata` on the raw fact only. A recalled observation has
none, but a recall with `include.source_facts` returns the raw facts it was
built from. With `showSources` on, the plugin asks for them and appends a label
to each note: `(src: claude-code@devbox | proj_… | thr_… | claude-haiku-5-5/low)`.
Identical sources merge, at most two are listed, the rest is counted
(`+3 more`). Values come from other clients, so each is cut to 64 characters
and limited to letters, digits and `._:@/+-`.

## Settings

| Key | Default | Meaning |
|---|---|---|
| `apiUrl` | `http://127.0.0.1:8888` | Hindsight API base URL |
| `bankId` | `bb` | memory bank shared by all clients |
| `apiKey` | empty | optional bearer token, stored as a secret |
| `allowRetain` | `false` | let agents write to the bank |
| `enableReflect` | `false` | let agents call reflect (server-side LLM call) |
| `timeoutMs` | `60000` | per-request timeout; `hindsight_reflect` always waits 290000 (an LLM call on the server; Node's fetch stops at 300 s) |
| `autoRecall` | `false` | add recalled memory to each user message (see below) |
| `autoReflect` | `false` | wait up to 90 seconds for a memory summary before the first turn |
| `autoReflectApiUrl` | empty | Hindsight API for auto-reflect only; empty: `apiUrl` |
| `autoRetain` | `false` | save each finished turn to the bank (see below) |
| `showSources` | `false` | label each recalled note with its source (see Provenance); applies to the tool and auto-recall |
| `minReranker` | `0.2` | auto-recall: drop notes whose reranker score is a smaller share of the best score of the same search |
| `minRerankerShortNote` | `0.5` | auto-recall: the same floor for an observation under 60 characters with no source text |
| `minRerankerNoProject` | `0.5` | auto-recall: the same floor for a note that names no project (wiki, imports, other clients); above 1 keeps them out |
| `topicApiUrl` | empty | System One decision model that names the topic of a message and leaves out notes that do not help with it; empty: search without it |
| `judgeApiUrl` | empty | OpenAI-compatible API (such as `https://host/v1`) whose models pick the notes to show; empty: the floors and `topicApiUrl` decide |
| `judgeApiKey` | empty | key of that API, stored as a secret |
| `judgeModels` | empty | model ids, comma separated; each one votes |
| `minRerankerSameTopic` | `0.7` | auto-recall: the same floor for a note of another project on the message's topic, and for any note only the topic search found |
| `activeRecall` | `false` | answer the Pi helper (see Topics and moments) |
| `skipRetainPlugins` | empty | auto-retain: plugin ids, comma separated, whose threads are not saved |
| `shortQueryChars` | `40` | auto-recall: a shorter message is searched with the thread title and the end of the last answer |
| `minFollowUpChars` | `240` | auto-retain: shortest answer saved from a turn no user message started |

## Automatic recall and retain

Both are off by default. Switch them on with
`bb plugin config hindsight-memory set autoRecall true` (or `autoRetain`).

**autoRecall.** bb cannot rewrite a prompt in a hook, so the plugin holds the
user's message with `message.dispatch`, recalls memory on `message.queued`,
adds it to the queued message as an agent-only block (the agent sees it, the
person does not), and asks core to dispatch again. Every failure sends the
message on without memory. The message waits for the recall (at most 8 s, and 4 s more for the list judge) and
shows as a queued card meanwhile. Steers, agent and system messages, and
"Send now" are not enriched. Auto-recall keeps a note when every raw fact
behind it comes from the current BB project. A note whose facts all come from
the thread itself is left out: the thread already holds it. A note that names
no project (wiki, imports, other clients) needs a share of the best
score of at least `minRerankerNoProject`, and a message shorter than `shortQueryChars` gets
none of those. Notes of another project
come only when they are on the message's topic (see Topics and moments). An observation built from
several facts can conflate decisions from different dates. Use the manual
tools when you need to search across projects.

**List judge.** With `judgeApiUrl` and `judgeModels` set, language models pick the
notes instead of the project rule and the floors above. Each gets up to 30 found notes of any
project as one list, with the thread title, the end of the last answer and the message, and
chooses at most 5, often none. A note all of them chose is shown whole, a note
only some chose is cut to 300 characters. Notes under 80 characters are never offered.
A model has 4 s; without its vote the others decide, and without any vote the rules above do.
This sends the message and the found notes to that API, so choose one you trust with the
whole bank. Requests use `reasoning_effort: "none"`.

The block stays in the thread's context for good, so it is kept small. It is
cut to 3000 characters (lowest ranked notes go first, a line says how many were
left out). A note already given to a thread is not added again; the memory of
given notes is a window of the last 10 blocks, so after a long thread or a
context compaction a note can come back. A message that finds only repeats goes
on without a block.

Rows of one grouped dispatch reach the agent as one message, so they share a
ceiling of 3600 characters: a pair gets 1800 each, three or more rows get 1200
each and only the first three rows of the group get a block at all (no recall is
made for the rest). Hindsight answers recalls one after another, so a long queue
of separate messages ran into the 8 s limit (measured: of 20 queued rows 12
lost their memory). So at most 6 recalls per thread are on the way at once. A row
over that waits for a slot, in order, for at most 8 s; if none frees up it goes on
without memory (`reason=busy` in the log). The 8 s timeout of a recall starts
when it is sent, so a row that waited still gets its full time. A message is held
for 16 s at most. The limit is per thread and fixed in code (`MAX_CONCURRENT_RECALLS`).

If the server does not answer, times out or answers 5xx on two recalls in a row,
auto-recall stops holding messages for a minute (`auto-recall: server down` in
the log): messages go on at once without memory, and rows already waiting for a
slot skip their recall (`reason=server-down`). The next message after the pause
tries again; a recall that works logs `auto-recall: server back`. A 4xx answer
(a wrong bank, a bad key) does not count and resets the count: the server is up.
A slow but healthy server can open it too: two recalls in a row over 8 s. Since
0.6.2 none of 247 auto-recalls in the log took that long. Rows that arrive
together right after the pause may all try the server, up to 6 per thread.

If bb changes the queued message while the recall runs (several messages
waiting at once, for example a queue or a group), the plugin updates the newest
version it was told about. If bb still refuses the update, it reads the message
again and retries once, only when the message changed, still waits for this
plugin and has no block yet. Anything else sends the message on without memory.

**autoRetain.** When a turn finishes (`thread.idle`), the turn is saved as one
entry, appended to a per-thread document:

```
User (2026-12-27 08:05 UTC): <opening message>            (rows of a grouped dispatch: all of them, in order)

User (steer): <steer>              (up to 5, each cut to 1500 characters)

Assistant (2026-12-27 08:31 UTC): <final answer>
```

The times matter: Hindsight dates an appended turn as a whole and reads the
end of the thread again with it, so undated old messages got the new day.

The opening message is cut to 4000 characters and the answer to 10000. A
child thread saves its answers without the opening message, which is the brief
its parent wrote, and skips answers under `minFollowUpChars`. Only the
last assistant message of the turn is saved, not tool calls or intermediate
text. A message that only waits (held by auto-recall, queued behind a running
turn) is saved when it is dispatched, not before. Messages written by agents
or the system, hidden threads, empty answers and text that looks like a secret
are skipped. The text goes to the server's LLM for fact extraction.

**autoReflect.** The first user message of a new visible thread waits for one
reflect request, for at most 90 seconds. A child thread gets none: it starts
from its parent's brief. When enabled, auto-recall runs in
parallel. The plugin adds available memory to that first message only. If
neither lookup yields usable memory, BB shows a notice and starts the thread.

Reflect uses raw facts and experiences, not consolidated observations or mental
models. The plugin discards summaries with no source facts or with sources
outside the current BB project. It asks for dated facts and the latest confirmed
decision when records conflict. The block is `source="auto-reflect"`, at most
4000 characters.

Reflect is an LLM call on the server. `autoReflectApiUrl` sends it to another
Hindsight API, such as a second process on the same database with a faster
reflect model; empty means `apiUrl`. Measured on this host: the whole reflect
took 60-180 s and more with `deepseek-v4.1-flash`, 17 s with `claude-haiku-5-5`.

At most two reflects run at once; a thread that finds both busy gets none
(`auto-reflect: skipped reason=busy`). While the recall breaker is open no
reflect starts, and a failed reflect does not count for it. A first message that
looks like it holds a secret starts no reflect (`reason=secret`). Each new
thread costs one LLM call on the server, and the answer is in memory only: a
plugin reload loses an answer not yet delivered.

Recalled notes are marked as background, not instructions, but they are still
text from the bank: a poisoned memory can steer an agent. Keep the bank clean.

## Topics and moments

**Topics.** They need a bank whose `entity_labels` has the groups `topic` and `kind`
with `tag: true`, so the server tags every new fact with `topic:<name>` and
`kind:<name>`. The plugin offers the bank's own list of topics to the model at
`topicApiUrl` (`POST /v1/systemone`, 2 s at most). An answer below 0.7 confidence,
"other" or a failure leaves the search as it was. A sure topic ranks its notes
higher and lets them in from other projects. When a thread starts on a topic or
turns to it, a second search brings its `state`, `decision`, `preference` and
`reference` notes. The same model then reads the message with each found note and
leaves out the notes that do not help with it; if it fails, all of them stay. The
card says how many were left out. The kinds are profile, preference, decision, state, reference,
howto and lesson. A `howto` note is stored with the bank strategy `card`; define it
as `{"retain_extraction_mode": "verbatim"}` to keep the card word for word.

**Moments.** bb cannot see a tool call before it runs. Copy
`pi/hindsight-moments.ts` to `~/.pi-bolt/agent/extensions/` (or
`~/.pi/agent/extensions/`) on each machine and set `activeRecall`. The first run of
a tool with a run card and a risky command with a lesson in memory stop once and
show the note; the second try runs. A failed run gets notes about the tool. After a
compaction the thread's own decisions and state come back. The rules live in
`lib/moments.ts`. With the plugin down the helper does nothing.

## Memory cards

Every read and write shows in the thread as a card under the message it belongs to:
auto-recall, auto-reflect, the tools, the moments of the Pi helper and auto-retain. A
read shows the request and the notes that came back, also when nothing did or the
server failed. A write shows the text that was sent and, once the server has worked
through it, the facts it kept. Facts of a write are found by `card_id` in their
metadata. Cards live in the plugin's own database for 90 days; they are not messages
and never reach the model. A thread shows its newest 200.

## Logs

`bb plugin logs hindsight-memory` shows one line per action with its result:

```
loaded: bank=bb api=http://127.0.0.1:8888 autoRecall=false autoRetain=false allowRetain=false enableReflect=false
settings changed: autoRecall=true apiKey=set
auto-recall: hold thread=thr_…
auto-recall: memory added thread=thr_… row=… query_chars=48 results=5 block_chars=612 recall_ms=174 total_ms=190
auto-recall: no memory found | failed (status=500 | error=…)
auto-recall: server down, messages go on without memory pause_ms=60000 | server back
auto-reflect: started | ready answer_chars=1999 ms=17000 | nothing to add | added wait_ms=… | skipped reason=busy | failed
auto-retain: saved thread=thr_… harness=claude-code chars=214 ms=35
auto-retain: skipped thread=thr_… reason=hidden | no-answer | secret
tool hindsight_recall: ok thread=thr_… bank=… results=3 ms=120
```

A log line never holds message text, queries, memory text, an answer, a server
response body or the API key. An HTTP failure logs only the status. The
settings line names a changed secret as `apiKey=set` or `unset`.

## Safety

- The plugin refuses recognized password, 2FA seed, key, and token shapes on the
  way into Hindsight and filters them from output. This is a heuristic. Never
  paste secrets into a thread or pass them to a memory tool.
- HTTP errors report the status, not the response body.
- Retain and reflect send text to LLM providers configured on the Hindsight server.
  The automatic project filter controls what the plugin injects. It does not
  partition the shared bank or replace access control.

## Layout

- `server.ts`: plugin factory, settings and tool registration.
- `lib/auto.ts`: auto-recall and auto-retain hooks.
- `lib/prompt.ts`: prompt text helpers and the memory block format.
- `lib/log.ts`: log line helpers: fields, error reasons, API origin.
- `lib/provenance.ts`: per-thread facts, retain metadata, source labels for recall.
- `lib/shown.ts`: which recalled notes a thread already got.
- `lib/limit.ts`: a counting semaphore per key (recalls per thread).
- `lib/hindsight-client.ts`: HTTP client, timeout, cancel, error mapping.
- `lib/breaker.ts`: stops auto-recall while the server is down.
- `lib/topics.ts`: the topic of a message, topic and kind tags of a note.
- `lib/cards.ts`, `lib/cards-contract.ts`, `lib/cards-ui.tsx`: memory cards: the record, the contract and the view.
- `lib/moments.ts`: rules and searches for the Pi helper.
- `pi/hindsight-moments.ts`: the Pi / Pi-Bolt extension that catches tool runs and compactions.
- `lib/reflect.ts`: the auto-reflect query and its block.
- `lib/secret-guard.ts`: credential shape checks at the memory boundary.
- `test/hindsight.test.ts`, `test/auto.test.ts`, `test/logs.test.ts`, `test/provenance.test.ts`, `test/recall-limits.test.ts`, `test/retain-turns.test.ts`, `test/recall-race.test.ts`, `test/recall-group.test.ts`, `test/limit.test.ts`, `test/recall-concurrency.test.ts`, `test/breaker.test.ts`, `test/auto-reflect.test.ts`: tests against a local mock HTTP server and the SDK fake host. They never call a live API.

## Development

```sh
npm install
npx vitest run
npx tsc --noEmit
bb plugin build .
bb plugin publish --check
```

## License

MIT, see `LICENSE`.
