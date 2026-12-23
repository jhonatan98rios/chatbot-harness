# Architecture — Bun Harness

Status: draft. Decisions and open items are in [decisions.md](decisions.md). The Rust legacy is in `../harness/` and serves only as reference.

## 1. Flow

```
WhatsApp → Lambda → SQS FIFO (one queue per tenant, group = chatId) → Bun Harness → Haiku (Anthropic API)
                                                                              ↓
                                                                    WhatsApp Cloud API (reply)
```

- **Lambda** (outside this repo): receives the WhatsApp webhook, identifies tenant and chat, stamps the message with its timestamp, and publishes to the tenant's queue with `MessageGroupId = chatId`.
- **SQS FIFO:** one queue per tenant. One message per chat is in flight at a time (D41). A message is deleted only when its reply is final (D25). Invalid messages go to a dead-letter queue (D29). Redeliveries are capped (D30).
- **Harness:** stateless. Per message it reads the chat from MongoDB, stores the human entry, calls Haiku with the whole thread when no reply exists yet, stores the reply, sends it, records the delivery state, and deletes the SQS message (D39).

## 2. Handling one message

Let `M` be the inbound message, with `messageId` as its key.

1. The poller receives one SQS message.
2. The controller decodes and validates the body with zod. Invalid input goes to the dead-letter queue (D29).
3. The gateway checks the tenant (D59): not active is discarded, billing not active is stored without a reply. Otherwise the service reads the chat document by `(tenantId, chatId)`.
4. **Reply exists** (an assistant entry with `replyTo = M.messageId`):
   - `delivery` is `sent`, `unconfirmed`, or `rejected`: acknowledge, done.
   - `delivery` is `sending`: set it to `unconfirmed` (conditional), acknowledge. Do not send (D46).
   - `delivery` is `pending`: go to step 7 with the stored text. Haiku is not called (D45).
5. **No reply yet.** Append the human entry for `M` if absent (conditional, D42). If another copy is being stored, stop without acknowledging.
6. Plan compaction, reserve quota, and compact if planned (section 8). Without quota, acknowledge and stop: `M` stays stored (D60). Build the thread: all entries of the chat, including `M`, in conversation order (D31, D68). Call Haiku (D2). On failure, stop without acknowledging (D44). Store the assistant entry with `replyTo = M.messageId`, `delivery = pending`, as a conditional write. If it already exists, another handler won: stop without acknowledging.
7. Set `delivery = sending` (conditional from `pending`). Send through the WhatsApp Cloud API. Map the response (D49):
   - 2xx: set `sent`, acknowledge.
   - 429: set `pending`, do not acknowledge, redelivery.
   - other 4xx: set `rejected`, acknowledge, alert.
   - 5xx, timeout, or network error after the request was sent: set `unconfirmed`, acknowledge, alert.

Failure in storage before step 7 leaves the message unacknowledged: it is redelivered and resumes from the stored state. Failure to write `sent` after a 2xx leaves `sending`; the redelivery marks it `unconfirmed` and does not resend. The reply was in fact sent, so the state is conservative but no duplicate occurs.

## 3. Ordering and concurrency

- Messages of one chat are handled one at a time, because the FIFO group is the chat (D41).
- Messages of different chats and tenants are handled independently. A global limit on simultaneous Haiku calls (`MAX_CONCURRENT_INFERENCES`) is a semaphore. It limits API calls, not local resources.
- The thread is sorted by the Lambda timestamp of the messages, not by read or write order (D31). Each reply goes right after the message it answers (D68).
- Several harness processes may run (D37). No process holds chat state.
- The visibility timeout is longer than the worst-case handling time (D48). A redelivery while the first copy is still running would otherwise mark the reply `unconfirmed` by mistake.

## 4. Statelessness

- Between messages, the process holds no chat, no dedupe set, no cache, and no unanswered list (D39).
- Business Context is read per message (D9).
- Connection pools (MongoDB, Anthropic, AWS, WhatsApp) are the only long-lived objects.

## 5. Storage model

One MongoDB document per chat (D33):

```
chats: {
  tenantId, chatId,
  entries: [
    { role: "human", messageId, text, receivedAt },
    { role: "assistant", replyTo: messageId, text, receivedAt, delivery: "pending" | "sending" | "sent" | "unconfirmed" | "rejected" }
  ],
  lastUpdatedAt
}
tenants: { tenantId, businessContext }
```

- Human append: conditional on no human entry with the same `messageId` (D42).
- Reply creation: conditional on no assistant entry with the same `replyTo` (D46). This is the key of the reply.
- Delivery transitions: conditional updates on one assistant entry, from the expected state (D46).
- Compaction: whole-document replacement (section 8). No versions.
- Every query and update includes `tenantId`.

## 6. Payload

Order: system prompt + tenant Business Context + whole thread in conversation order (D31, D68). Assistant entries are sent as assistant turns.

Token budget: `context_window - system_prompt - business_context - thread - reserved_output - margin`. Exact Haiku window values are not defined here yet.

## 7. Business Context

- One per tenant, in its own MongoDB document. Read for each message (D9).
- Never copied into chat documents and never compacted.
- An update takes effect on the next message.

## 8. Compaction

- A separate module (D26). Message handling calls it before a reply (D60).
- Runs on a whole chat. The compacted thread replaces the chat document as a whole (D20, D33).
- Accepted only if the new thread is strictly smaller by the project's metric.
- Order before a reply: plan the compaction, reserve quota for the compacted size, compact, call Haiku (D60, D67). If the summary fails, the chat is kept whole, or only cut when it is above the forced cap (D61, D69), and the reservation is raised to cover it. If the quota does not allow that, the message stays stored without a reply.
- Code: `domain/compaction-plan.ts` decides, `services/chat-compactor.ts` runs the plan, `services/quota-guard.ts` holds the reservation.
- The threshold number (D35) and document size handling (D47) are open.

## 9. Media

Out of initial scope. When it enters: S3 references in the chat, binaries downloaded only for inference, with concurrency and size limits.

## 10. Observability

Prometheus metrics at `GET /metrics` (`METRICS_PORT`, default 8081). A bind failure disables only observability, never processing.

Initial suggestion (to be confirmed):

| Metric                               | Type      | Labels                       |
| ------------------------------------ | --------- | ---------------------------- |
| `inference_requests_total`           | counter   | `result`                     |
| `inference_request_duration_seconds` | histogram | —                            |
| `inference_in_flight`                | gauge     | —                            |
| `messages_handled_total`             | counter   | `tenant_id`, `outcome`       |
| `replies_by_delivery_total`          | counter   | `tenant_id`, `delivery`      |
| `chat_compaction_total`              | counter   | `tenant_id`, `result`        |
| `tenant_daily_usage`                 | gauge     | `tenant_id` (depends on D12) |

`unconfirmed`, `rejected`, and dead-letter queue depth are alerted. Never use message content as a label.

## 11. Code layout

```
src/
  domain/        entities and pure rules (thread order, compaction plan, tenant gate). No imports from other layers.
  dtos/          edge validation with zod. Turns untrusted input into domain types.
  repositories/  storage ports (chats, tenants, usage) and their MongoDB adapters. Depends on domain only.
  services/      gateway, message flow, reply delivery, compaction, quota. Dependencies come from the constructor.
  controllers/   entry point of each input (SQS body today). Decodes, validates, calls a service.
  index.ts       composition root. Starts nothing.
test/
  support/       test doubles (fake inference, fake summarizer, recording sender). Production adapters live in src/.
```

- Dependencies point inward. `dependency-cruiser` enforces it (`docs/quality.md`).
- `ChatMessageService` follows section 2 (stored replies, delivery states). The SQS poller, the Anthropic adapter, and the fake WhatsApp connector exist; so do the MongoDB adapters. The WhatsApp Cloud API adapter is not written yet.

## 12. Configuration

See `.env.example`. `MAX_CONCURRENT_INFERENCES=4` is the default. `MONGO_URI` is required (D13). Timeouts and the visibility timeout (D48) are set with the clients.
