# Changelog

## 0.6.1

- Auto-retain asks Hindsight for the bank's `conversation` retain strategy, so a finished turn is extracted as a dialogue (the settled outcome) and not as a standalone document. The `hindsight_retain` tool keeps the bank's default strategy: a note is not a dialogue. A bank without a `conversation` strategy uses its defaults.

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
