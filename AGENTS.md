# AGENTS.md — Bun Harness

Instructions for agents changing this repository. Before changing chat flow, cache, compaction, persistence, or inference, read `docs/architecture.md` and `docs/decisions.md`.

If there is a conflict or an undocumented decision, do not invent a rule: raise the question. Items marked **Open** in `docs/decisions.md` must not be implemented as if they were decided.

## Language

All Markdown and documentation in this repository is written in English. No exceptions. This applies to `README.md`, `AGENTS.md`, everything under `docs/`, and any new `.md` file. Code comments and config comments are also in English.

## Mission

Receive messages from SQS (one queue per tenant), keep chat snapshots in memory and in MongoDB, build the payload, and call Haiku. The reply goes to WhatsApp.

## Never do

- Do not break tenant isolation. Every read, write, and reference validates `tenant_id`.
- Do not change a published snapshot. Create a new complete version and swap the reference.
- Do not treat eviction as deletion. Removing from the cache does not change MongoDB.
- Do not protect `processing` chats from eviction.
- Do not change the eviction policy: remove the chat with the oldest `last_updated_at`, whole.
- Do not keep raw WhatsApp history or a permanent copy without compaction.
- Do not duplicate Business Context inside chats.
- Do not store media binaries in MongoDB or in the cache.
- Do not accept a compaction that does not reduce size.
- Do not overwrite a newer version: use CAS by version.
- Do not pull messages from SQS without space in the tenant buffer.
- Do not hold a lock during network calls, MongoDB calls, or inference.
- Do not introduce Redis, local inference, or a new distributed architecture without an explicit decision.

## When finishing a change

1. Check the invariants above and `docs/architecture.md`.
2. Add or update tests for concurrency, tenant isolation, whole-chat eviction, overflow, invalid compaction, and version conflict, when applicable.
3. Run `bun run check` (the quality gate, see `docs/quality.md`). Do not suppress a rule with `eslint-disable` and do not adjust a limit to pass. If a rule seems wrong, record the doubt in `docs/decisions.md`.
4. Report what changed, which checks ran, and which limitations remain.
