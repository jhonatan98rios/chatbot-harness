# Decisions — Bun Harness

Record of the decisions for the port of the Rust harness to Bun + TypeScript. Status: **Decided** or **Open**. Open items must not be implemented as if they were rules.

## Decided

| #   | Decision                                                                                     | Reason                                                                             |
| --- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| D1  | Runtime: Bun + TypeScript.                                                                   | Port of `harness/` (Rust), which stays as legacy reference.                        |
| D2  | Inference: Anthropic API, Haiku model (`claude-haiku-5-5`).                                  | Replaces the local llama-server. Inference is remote and has no per-slot capacity. |
| D3  | No fair queue / round-robin between queues.                                                  | Haiku does not have the local hardware monopolization problem.                     |
| D4  | In-memory queues, per tenant.                                                                | Initial scale: ~10 tenants.                                                        |
| D5  | Up to 20 active chats in memory per tenant.                                                  | Initial scale. Replaces the Rust `max_chats_per_tenant=100`.                       |
| D6  | Eviction: remove the whole chat with the oldest `last_updated_at`, even if it is processing. | Kept from Rust (`docs/architecture.md` §4).                                        |
| D7  | One SQS FIFO queue per tenant.                                                               | Flow: WhatsApp → Lambda → SQS → harness → WhatsApp API.                            |
| D8  | A daily limit per tenant exists, but it is high, only for misuse in extreme cases.           | Business requirement. Parameters are in D12.                                       |
| D9  | Business Context: one per tenant, never compacted, never duplicated in chats.                | Inherited from Rust.                                                               |
| D10 | Media (S3) out of initial scope; chats are text only.                                        | Inherited from Rust (scope 0.1.0).                                                 |

## Open

| #   | Question                                                                                                                                                                  | Options under consideration                                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| D11 | Fall back to OpenAI when inference fails or is delayed?                                                                                                                   | (a) remove; (b) keep with a new rule (there is no on-prem server to compare against anymore). |
| D12 | Daily limit: unit (tokens, messages, cost in USD), where to count (memory, MongoDB, SQS), reset (timezone), behavior when exceeded (refuse, queue, notify the customer).  | Nothing defined.                                                                              |
| D13 | MongoDB: required before any real client?                                                                                                                                 | Without Mongo, eviction erases the chat history (the `MemoryStore` does not persist).         |
| D14 | Compaction: by LLM (Haiku) with retries, or line truncation as in the Rust `TruncatingCompactor`?                                                                         | Nothing defined.                                                                              |
| D15 | Contract of the message published by the Lambda (fields: tenant, chat, timestamp, text, id).                                                                              | The Lambda is not in this repo.                                                               |
| D16 | Sending to WhatsApp: retry, error handling, and SQS delete rule.                                                                                                          | Proposal: delete only after a successful send.                                                |
| D17 | Quality: single gate `bun run check` with typed lint, complexity, line limits, layers, dead code, duplication, secrets, and tests. Limits and tools in `docs/quality.md`. | Proposal. Becomes decided after answering Q1–Q5 in `docs/quality.md`.                         |

## Inherited from Rust that apply to the port

- Tenant isolation in every read, write, and reference.
- Immutable snapshot; an update creates a new complete version.
- Eviction never deletes or changes persistence.
- Compaction is accepted only if it reduces size by the project's metric.
- Persistence with version control (CAS) before swapping the snapshot in the cache.
- No lock held during I/O (Mongo, SQS, HTTP).
- Metrics per tenant, with no message content and no unbounded IDs as labels.
