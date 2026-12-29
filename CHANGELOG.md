# Changelog

## 0.18.1

- `skipCards` leaves out the run card of a tool in the threads of a plugin, written as `plugin:tool`. For a plugin whose instructions already hold the exact commands: the card about another option of the tool only made its threads run the first command twice.

## 0.18.0

- Auto-retain saves turns through Hindsight sessions instead of plain retains. Needs Hindsight 1.4.1 or newer with `HINDSIGHT_API_ENABLE_SESSIONS=true` and `HINDSIGHT_API_SESSION_SAVE_EVERY_TURNS=1`. On ten real threads of several days every fact matched to a message got the right day (84 of 84) instead of 85%, and fewer facts had an error. Threads begun before the update go on in the same document.
- The Pi helper takes the right command name out of a shell line. It used to cut names out of quotes, comments, loops and braces: hints after about half of the checked failures were looked up for "n", "done" or "-A42". It now also asks only about a command that can have failed: one the error names, or one of the last statement (any of them under `set -e`).

## 0.17.0

- The first message of a new thread gets a short summary instead of single notes (`autoReflect`, `briefModel`). One model writes it from up to 50 notes that recall finds, with a second search by kinds for what was decided and where things stopped. Every point must name its notes; the plugin shows the days they were saved and drops a point that names none. When there is nothing to say or the model fails, the picked notes go out as usual. On 48 first messages of real threads 33 got a summary, 20 of those both checking models called needed and 1 off the subject; the model took 2.5 s in the middle case. About one point in nine was not exact, so the block says to check facts.
- The server's reflect no longer runs at the start of a thread: 28 s in the middle case, 90 s at most, and in four weeks 351 summaries out of 617 tries. `autoReflectApiUrl` is gone; the `hindsight_reflect` tool stays.
- `showCards` hides the memory cards under messages. They are still recorded, so switching them on again shows the earlier ones.

## 0.16.0

- The judges first name what the assistant has to do after the message, then pick the notes for that. "1 is done, add 2-4" found nothing before: nobody had said what 2-4 are. On the 100 labelled messages a note both labels call useful now reaches 41 of 49 messages instead of 35; the share of useful ones among notes shown whole goes from 62% to 56%, and an answer takes about 0.3 s longer. A rule to take only the later of two contradicting notes was tried and dropped: one model then picked nothing.

## 0.15.0

- Saved messages carry their time. Without it, facts of earlier turns that the server read again with a new one were dated today.
- Notes of the message's topic are ordered by the server's final score, which counts how new a note is, instead of the reranker's alone. How much the date weighs is set on the server (`HINDSIGHT_API_RECENCY_*`).
- A judge's vote written as `{"show":12}`, without brackets, counts.
- The Pi helper looks through the `rtk` wrapper, no longer takes the 1 of `2>&1` for a command, and after a failed line asks about the command the error names, or else the last one.

## 0.14.0

- Auto-recall can let language models pick the notes (`judgeApiUrl`, `judgeApiKey`, `judgeModels`). They get up to 30 found notes as one list, from every project, with the thread title and the end of the last answer, and choose at most 5 each. A note all models chose is shown whole; one that only some chose is cut to 300 characters. On 100 new messages labelled by two other models, a note both labels call useful reached 35 messages instead of 15. 62% of the notes shown whole were useful, against 20% before. It takes about 1.3 s more.
- With these models on, notes under 80 characters are left out: of 292 such notes 3 were useful.
- If one model fails, the other decides; if all fail, the floors and the decision model of 0.13.0 do.

## 0.13.0

- Auto-recall floors are a share of the best score of the same search, no longer absolute scores: Hindsight's docs say scores of different queries are not comparable, and another reranker has another scale. The settings keep their names; `minReranker` is now 0.2 and `minRerankerNoProject` 0.5. On 45 real messages with bge-reranker-v2-m3 the agent gets 29 notes, 7 of them useful, where the old floors let through 5 with 1 useful.
- Without a decision model a note also needs a score of 0.3 of its own, because some note is always the best of its search.
- Notes with no kind after a failed run need half of the best score instead of 0.7.

## 0.12.0

- Auto-retain keeps the real answer when a background task reports before the turn is over. The report joins the turn, and bb then hands out the agent's remark on it ("a late notice, nothing changes") as the last text; the answer before it was never saved. Now both are.
- Auto-recall asks for `mid` with room for 8000 tokens instead of `low` with 1024. The server cut the ranked list before the plugin's own filters, which drop most of it. On 70 real messages 93 notes instead of 52 pass them with the larger room alone.
- Source facts get 16000 tokens instead of 2048: a note whose sources did not fit counted as foreign.
- Notes after a failed run and before a risky command are filtered by kind on the server. The plain search returned hardly any typed notes. The decision model picks among them; the reranker floor (it gave the lesson about a wiped disk 0.1) applies only while that model is away.

## 0.11.0

- Auto-recall asks the decision model (`topicApiUrl`) whether each found note helps with the message, and leaves out those that do not. On 401 hand-labelled notes of a live fortnight 39% were useful and 31% off topic; the reranker score could not tell them apart. The model kept 113 of the 158 useful ones and dropped 99 of the 122 off-topic ones, in 0.23 s.
- Every note carries the time it was saved, in auto-recall, in the tools and after a compaction. Before, "the server is down" and the later "the server is back" looked equally fresh.
- Memory cards are closed until clicked.
- The card of a saved turn lists the facts of that turn. The server takes a thread's last chunk apart again with every turn, and the card also listed what earlier turns had said; now it only counts those.
- The Pi helper no longer takes words of a script or a file for commands. "db" in a Python script brought notes about a switchboard "DB-0". Notes after a failed run and before a risky command also have to help, by the same decision model.

## 0.10.0

- Memory cards: every read from the bank and every write to it shows as a card in the thread, with what was asked and what came back, or what was sent and which facts were kept. Nothing of it reaches the model.
- The Pi helper takes the machine's name from bb, so run cards match on macOS too, and knows `gog.exe`, `docker.cmd` and paths with backslashes.
- A note saved with `hindsight_retain` gets a document of its own, `note:<id>`, and the facts carry `card_id` in their metadata.

## 0.9.0

- Topics: a small decision model (`topicApiUrl`) names the topic of a message. Notes tagged with it rank higher and may come from another project.
- At thread start and when the topic changes, auto-recall also searches the topic's state, decisions, preferences and reference notes.
- `hindsight_retain` takes a `kind`. `howto` is one run card per tool and machine, `state` one note per thread; a new one replaces the old one.
- `hindsight_retain` refuses text with the value of a secret variable.
- Pi helper (`pi/hindsight-moments.ts`, setting `activeRecall`): run cards before a tool's first run, notes after a failed run, lessons before a risky command, the thread's own decisions after a compaction.
- `skipRetainPlugins`: turns of threads started by the listed plugins are not saved.

## Unreleased

- The "started without memory" warning has a close button. Closing it hides the warning in that thread for good.

## 0.8.0

- `autoReflect` waits up to 90 seconds to attach a project summary to the first message. Auto-recall runs alongside it when enabled. If neither supplies context, BB starts the thread with a warning. `autoReflectApiUrl` can route reflect to a separate Hindsight API.
- Automatic injection excludes notes of another project. `minRerankerOtherProject` is removed.
- Auto-recall leaves out notes whose facts all come from the thread itself: over a live fortnight 43% of the notes it added were such repeats. It takes an observation built from several facts when all of them belong to the project, and a note that names no project (wiki, imports, other clients) from a score of `minRerankerNoProject` (new setting, default 0.7; above 1 keeps them out). A message shorter than `shortQueryChars` still gets notes of its own project only.
- A child thread gets no auto-reflect and its turns are saved without the opening message, which is the brief its parent wrote; answers under `minFollowUpChars` are skipped. 84% of the reflect summaries had gone to child threads, each held 25-45 s.
- Auto-retain keeps 10000 characters of the answer instead of 6000.
- Memory requests and results reject recognized passwords and 2FA seeds in addition to key and token formats. HTTP errors no longer send the response body to the agent.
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
