# AGENTS.md — Bun Harness

Instructions for agents changing this repository. Before changing message handling, persistence, compaction, or inference, read `docs/architecture.md` and `docs/decisions.md`.

If there is a conflict or an undocumented decision, do not invent a rule: raise the question. Items marked **Open** in `docs/decisions.md` must not be implemented as if they were decided.

## Language

All Markdown and documentation in this repository is written in English. No exceptions. This applies to `README.md`, `AGENTS.md`, everything under `docs/`, and any new `.md` file. Code comments and config comments are also in English.

## Mission

Receive messages from SQS (one queue per tenant, FIFO group per chat), read the chat from MongoDB, store the message, call Haiku with the whole thread sorted by timestamp, send the reply to WhatsApp, and delete the SQS message. The harness is stateless: nothing stays in process memory after a message is handled.

## Never do

- Do not keep chat, dedupe, cache, or unanswered state in process memory between messages (D39).
- Do not add debounce, batching, or per-chat buffers without a new decision (D40).
- Do not break tenant isolation. Every read, write, and reference validates `tenantId`.
- Do not edit a chat in place. A chat changes only by appending one message, or by being replaced whole by its compacted version. No partial edits, no partial deletes (D20).
- Do not version chats. There are no snapshots, forks, rewinds, version numbers, or compare-and-set (D33).
- Do not build the thread in read or write order. Sort by the Lambda timestamp (D31), with each reply right after the message it answers (D68).
- Do not delete an SQS message before its reply is sent (D25).
- Do not acknowledge a message whose append failed (D42).
- Do not send a reply whose delivery state is `sending` or `unconfirmed`. Never repeat an outcome-unknown send (D46).
- Do not call Haiku again when a reply is already stored for the inbound message (D45).
- Do not key replies by `chatId + timestamp`. The key is the inbound `messageId` (D46).
- Do not deduplicate with a check and a separate write. The append must be atomic in MongoDB (D42).
- Do not keep raw WhatsApp history or a permanent copy without compaction.
- Do not duplicate Business Context inside chats.
- Do not store media binaries in MongoDB.
- Do not accept a compaction that does not reduce size.
- Do not hold a lock during network calls, MongoDB calls, or inference.
- Do not introduce Redis, local inference, or a new distributed architecture without an explicit decision.

## When finishing a change

1. Check the invariants above and `docs/architecture.md`.
2. Add or update tests for tenant isolation, deduplication under concurrent copies, acknowledgement after the reply, redelivery of answered and unanswered messages, and invalid compaction, when applicable.
3. Run `bun run check` (the quality gate, see `docs/quality.md`). Do not suppress a rule with `eslint-disable` and do not adjust a limit to pass. If a rule seems wrong, record the doubt in `docs/decisions.md`.
4. Report what changed, which checks ran, and which limitations remain.
