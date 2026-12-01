## What you get

- Agent tools `hindsight_recall`, `hindsight_reflect` and `hindsight_retain` over one shared memory bank.
- Every bb harness and machine that points at the same Hindsight API and bank reads and writes the same memory.
- Optional auto-recall: matching notes are added to each message you send, as background for the agent.
- Optional auto-reflect: the server summarises what memory holds on the first message of a new thread, and the summary is added to your next message.
- Optional auto-retain: each finished turn (your message and the agent's final answer) is saved to the bank.
- Optional source labels: each recalled note shows the harness, machine, project and thread it came from.

## How it works

The plugin calls the HTTP API of a [Hindsight](https://github.com/vectorize-io/hindsight) server. Recall searches the bank. Reflect asks the server to reason over the bank with an LLM. Retain stores a note that the server turns into facts.

Auto-recall holds your message for a moment (at most 8 seconds), adds the notes the agent can see and you cannot, and sends it on. If the server is slow or down, the message goes on without memory. Notes already given to a thread are not repeated, and the block is capped at 3000 characters.

If the server stops answering, auto-recall pauses for a minute and messages go on at once.

Writing, reflect and the automatic modes are off until you switch them on in the plugin settings.

## Requirements

- bb 0.50 or newer.
- A running Hindsight server (API v1.3 or newer) that your machine can reach. The plugin does not start one.
- Retain, reflect and auto-retain send text to the LLM providers configured on your Hindsight server. Hidden threads are skipped, and text that looks like a key or token is never sent. Do not use them for content you cannot share with those providers.
