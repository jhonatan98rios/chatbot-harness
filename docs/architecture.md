# Architecture — Bun Harness

Status: initial draft. Decisions and open items are in [decisions.md](decisions.md). The Rust legacy is in `../harness/` and serves only as reference.

## 1. Flow

```
WhatsApp → Lambda → SQS FIFO (one queue per tenant) → Bun Harness → Haiku (Anthropic API)
                                                              ↓
                                                    WhatsApp API (reply)
```

- **Lambda:** receives the WhatsApp webhook, identifies tenant and chat, and publishes to the tenant's queue.
- **SQS FIFO:** one queue per tenant. Ordering and redelivery come from SQS.
- **Harness:** reads the queue, builds the payload, calls Haiku, and sends the reply through the WhatsApp API.

## 2. In-memory queues

- Each tenant has an in-memory queue, fed from SQS.
- The harness only pulls messages from SQS if the tenant buffer has space. Without this limit, messages stay invisible and the `VisibilityTimeout` expires, causing duplicates.
- `MessageGroupId = chatId`: FIFO already serializes messages of the same chat (one in flight per group). No extra ordering logic is needed.
- No fair queue. All tenant queues compete for the same global inference limit.

## 3. Inference concurrency

- A global limit on simultaneous calls to Haiku (`MAX_CONCURRENT_INFERENCES`), implemented as a semaphore.
- The semaphore limits API calls, not local resources. There is no `/props`, no slots, and no degraded mode.
- API rate limit (HTTP 429) and transient errors: retry with backoff. The exact handling is in D16 and still open.

## 3a. Code layout

```
src/
  domain/        entities and value types (ChatHistory, InboundMessage). No imports from other layers.
  dtos/          edge validation with zod. Turns untrusted input into domain types.
  repositories/  port (interface) for storage, plus adapters: in-memory today, Mongo goes here. Depends on domain only.
  services/      business logic. Receives its dependencies in the constructor.
  controllers/   entry point of each input (SQS body today). Decodes, validates, calls a service.
test/
  support/       test doubles (recording dispatcher, etc.). Adapters used in production code live in src/.
```

- Dependencies point inward. `dependency-cruiser` enforces it (`docs/quality.md`).
- The SQS poller (AWS SDK) is not written yet. It will call the controller with each message body.
- Chat history is a mutable entity, mutated only by the owning service before `save` (D20).

## 4. Chats and cache

- Maximum of `MAX_CHATS_PER_TENANT` (20) active chats in memory per tenant. Global byte limit: `MAX_CACHE_BYTES`.
- Immutable snapshot per chat. Updates create a new complete version.
- When a limit is exceeded, remove the chat with the oldest `last_updated_at`, whole. A `processing` chat is not protected.
- Eviction only removes the chat from memory. It deletes nothing from MongoDB. When a new message arrives, the chat is reloaded.
- `last_updated_at` (drives eviction) is separate from `last_persisted_at` (persistence confirmation).

## 5. Payload

Order: system prompt + tenant Business Context + chat snapshot + current message.

Token budget: `context_window - system_prompt - business_context - message - reserved_output - margin`. Exact Haiku window values are not defined here yet.

## 6. Persistence

- MongoDB stores versioned snapshots and Business Context per tenant.
- Writes use CAS: `update where {tenant_id, chat_id, version: previous}`. Zero updated documents means the version is stale: reload, do not overwrite.
- Without Mongo, the harness runs, but eviction loses history. See D13.

## 7. Business Context

- One per tenant, loaded once and kept in cache.
- Never copied into chat snapshots and never compacted.
- An update creates a new version; chats are not recompacted because of it.

## 8. Compaction

- Triggered by soft cap and hard cap, per chat (`SOFT_CAP_BYTES`, `HARD_CAP_BYTES`).
- Accepted only if the new snapshot is strictly smaller by the project's metric.
- Strategy (LLM or truncation) is open: see D14.

## 9. Media

Out of initial scope. When it enters: S3 references in the snapshot, binaries downloaded only for inference, with concurrency and size limits.

## 10. Observability

Prometheus metrics at `GET /metrics` (`METRICS_PORT`, default 8081). A bind failure disables only observability, never processing.

Initial suggestion (to be confirmed):

| Metric                                    | Type      | Labels                       |
| ----------------------------------------- | --------- | ---------------------------- |
| `inference_requests_total`                | counter   | `result`                     |
| `inference_request_duration_seconds`      | histogram | —                            |
| `inference_in_flight`                     | gauge     | —                            |
| `tenant_queue_depth`                      | gauge     | `tenant_id`                  |
| `chat_cache_entries` / `chat_cache_bytes` | gauge     | `tenant_id`                  |
| `chat_cache_evictions_total`              | counter   | `tenant_id`, `reason`        |
| `chat_compaction_total`                   | counter   | `tenant_id`, `result`        |
| `tenant_daily_usage`                      | gauge     | `tenant_id` (depends on D12) |

Never use message content as a label.

## 11. Configuration

See `.env.example`. Defaults aligned with the decisions: 20 chats per tenant, `MAX_CONCURRENT_INFERENCES=4`.
