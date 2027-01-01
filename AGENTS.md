# AGENTS.md — Bun Harness

Instructions for agents changing this repository. Before changing message handling, persistence, compaction, or inference, read `docs/architecture.md` and `docs/decisions.md`.

If there is a conflict or an undocumented decision, do not invent a rule: raise the question. Items marked **Open** in `docs/decisions.md` must not be implemented as if they were decided.

## Language

All Markdown and documentation in this repository is written in English. No exceptions. This applies to `README.md`, `AGENTS.md`, everything under `docs/`, and any new `.md` file. Code comments and config comments are also in English.

## Mission

Receive messages from SQS (one queue per tenant, FIFO group per chat), store each message in MongoDB, and delete it from SQS. Once a chat has been quiet for the debounce time, call Haiku with the whole thread sorted by timestamp and send one reply to WhatsApp for all its pending messages (D71). The harness is stateless: nothing stays in process memory after a message is stored or a chat is answered.

## Never do

- Do not keep chat, dedupe, cache, or unanswered state in process memory between messages (D39).
- Do not keep the debounce in process memory or in SQS. It lives in the chat document (D71).
- Do not answer a chat without claiming it (D71).
- Do not break tenant isolation. Every read, write, and reference validates `tenantId`.
- Do not edit a chat in place. The entries of a chat change only by appending one, or by being replaced whole by the compacted version. No partial edits, no partial deletes (D20).
- Do not replace a chat without keeping the messages that arrived since it was read (D73).
- Do not call Haiku outside the quota, for a reply or for a summary. Do not return the tokens of a call that was billed (D62, D73).
- Do not add pages, routes or an API for the admin panel. It is a separate application that only reads the usage data and the error events (D74, D76). A change to the format of that data must update `docs/tenants.md`, section 3.
- Do not put message content, validation issues or raw API errors in an error event, and do not let recording one stop a reply (D76).
- Do not write back a reply with a delivery state read before the reply was resumed. It would be sent twice (D46).
- Do not version chats. There are no snapshots, forks, rewinds, or version numbers (D33).
- Do not build the thread in read or write order. Sort by the Lambda timestamp (D31), with each reply right after the message it answers (D68).
- Do not delete an SQS message before it is stored in MongoDB (D25).
- Do not acknowledge a message whose append failed (D42).
- Do not send a reply whose delivery state is `sending` or `unconfirmed`. Never repeat an outcome-unknown send (D46).
- Do not call Haiku again for messages that a stored reply already answers (D45).
- Do not key replies by `chatId + timestamp`. The key is the last inbound `messageId` it answers (D46).
- Do not deduplicate with a check and a separate write. The append must be atomic in MongoDB (D42).
- Do not keep raw WhatsApp history or a permanent copy without compaction.
- Do not duplicate Business Context inside chats.
- Do not store media binaries in MongoDB.
- Do not accept a compaction that does not reduce size.
- Do not hold a lock during network calls, MongoDB calls, or inference.
- Do not introduce Redis, local inference, or a new distributed architecture without an explicit decision.

## When finishing a change

1. Check the invariants above and `docs/architecture.md`.
2. Add or update tests for tenant isolation, deduplication under concurrent copies, acknowledgement after storing, retries of answered and unanswered chats, messages that arrive while a chat is being answered, quota of the tenant and of the chat, and invalid compaction, when applicable.
3. Run `bun run check` (the quality gate, see `docs/quality.md`). Do not suppress a rule with `eslint-disable` and do not adjust a limit to pass. If a rule seems wrong, record the doubt in `docs/decisions.md`.
4. Report what changed, which checks ran, and which limitations remain.
