# Changelog

## Unreleased

- New setting `autoReflect` (off by default). The first user message of a new thread starts one reflect over the bank and waits for it at most 60 s, like the upstream integration; an answer in time is added to that message, a later one to the thread's next user message. New setting `autoReflectApiUrl` sends this reflect to another Hindsight API, such as one with a faster reflect model. The query asks for past, attributed facts only, never orders, following the upstream `hindsight-coding-agents` rules, in at most 200 words; an answer of `NO_RELEVANT_MEMORY` is dropped, and a first message that looks like it holds a secret starts no reflect. At most two reflects run at once.
- Auto-recall stops holding messages for a minute after two recalls in a row got no answer, timed out or got a 5xx. Messages then go on at once without memory, instead of waiting the 8 s timeout each. The next message after the pause tries again. A 4xx does not count and resets the count.
- `hindsight_reflect` waits up to 290 s, whatever `timeoutMs` says (Node's fetch stops waiting at 300 s). On a live server reflect answers took 62 s to over 180 s, so the 60 s request timeout cut them off.
- The tools stop their request when bb cancels the tool call (a stopped thread), instead of waiting for the timeout.
- Recall (auto-recall and the tool) asks the server not to send entities: nothing reads them. The answer is about 23% smaller; results and their order are the same.

## 0.7.1

- The secret guard also refuses a browser cookie export (JSON with `httpOnly`/`hostOnly`/`sameSite` and a `value`), a `Cookie:` header and a JWT. Before, a pasted cookie export went into auto-retain whole.
- A short message (under `shortQueryChars`) takes only notes of its own bb project. Its query is mostly the thread's context, and the reranker scored notes of other projects up to 0.99 for it; on 19 live short messages those were all noise.

## 0.7.0

- New settings for the thresholds below: `minReranker`, `minRerankerOtherProject`, `minRerankerShortNote`, `shortQueryChars`, `minFollowUpChars`. They apply at once, without a reload.
- Auto-retain also saves the answer of a turn no user message started: a turn woken by a background task, a workflow or an agent message. The answer goes into the thread's document without a `User:` part. Answers shorter than 240 characters (progress lines) are skipped.
- Auto-recall builds the query for a short message (under 40 characters, such as "Продолжай") from the thread title, the end of the last answer and the message.
- Auto-recall drops notes the reranker scored below 0.3, and notes from another project below 0.6. A note with no score or no known project is kept on the usual floor.
- Auto-recall adds the text of its longest source fact to an observation shorter than 60 characters. Without one, such a note needs a score of 0.5. Source facts are now always requested by auto-recall.
- `hindsight_retain` returns at once (`async: true`): fact extraction runs on the server in the background.

## 0.6.1

- Auto-retain and the `hindsight_retain` tool ask Hindsight for the bank's `conversation` retain strategy, so a finished turn or a note is extracted as a dialogue (the settled outcome) and not as a standalone document. A bank without a `conversation` strategy uses its defaults.

## 0.6.0

- First public release.
- Default `bankId` is now `bb` (it was a private bank name). Set `bankId` explicitly if you relied on the old default.
- Listing metadata for the bb marketplace, MIT license, install instructions.

## 0.5.3

- Limit concurrent auto-recall requests per thread (6), so a long queue of messages does not run into the recall timeout.

## 0.5.2

- Cap the memory block of a grouped dispatch (3600 characters in total; only the first three rows get a block).

## 0.5.1

- Fix a lost recall when bb changed a queued message during the recall (HTTP 409): update the newest version and retry once.

## 0.5.0

- Cap the memory block at 3000 characters and do not repeat notes already given to a thread.
- Auto-retain keeps the whole turn, including steers and grouped messages.

## 0.4.0

- Provenance metadata (`harness`, `machine`, `project_id`, `thread_id`, `model`, `reasoning`) and the `shared` observation scope on every retained item.
- `showSources` setting: label each recalled note with its source.

## 0.3.0

- One log line per action, without message text, memory text, server bodies or the API key.

## 0.2.0

- Optional auto-recall and auto-retain through bb hooks.

## 0.1.0

- Tools `hindsight_recall`, `hindsight_reflect` and `hindsight_retain`.
