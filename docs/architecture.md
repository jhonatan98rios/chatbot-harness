# Architecture — Bun Harness

Status: draft. Decisions and open items are in [decisions.md](decisions.md). The Rust legacy is in `../harness/` and serves only as reference.

## 1. Flow

```
WhatsApp → Lambda → SQS FIFO (one queue per tenant, group = chatId) → Bun Harness → Haiku (Anthropic API)
                                                                              ↓
                                                                    WhatsApp Cloud API (reply)
```

- **Lambda** (outside this repo): receives the WhatsApp webhook, identifies tenant and chat, stamps the message with its timestamp, and publishes to the tenant's queue with `MessageGroupId = chatId`.
- **SQS FIFO:** one queue per tenant. It keeps each chat in order until its messages are stored (D41). A message is deleted once it is stored (D25). Invalid messages go to a dead-letter queue (D29). Redeliveries are capped (D30).
- **Harness:** stateless (D39), in two independent halves that share only MongoDB (D71). The **intake** stores each message, schedules the reply of its chat, and deletes the SQS message. The **replier** looks for chats that have been quiet long enough, and answers all their pending messages with one Haiku call and one send.

## 2. From message to reply

### Intake, per SQS message

1. The poller receives one SQS message.
2. The controller decodes and validates the body with zod. Invalid input goes to the dead-letter queue (D29).
3. The gateway checks the tenant (D59). Not active: the message is discarded. Billing not active: it is stored, and no reply is scheduled.
4. Otherwise one conditional write appends the human entry if absent (D42), sets `replyAt` to now plus the debounce, and sets `pendingSince` if the chat had no schedule (D71). A repeated message changes nothing.
5. Acknowledge. A failure before this leaves the message in SQS: it is redelivered.

### Reply, per due chat

One loop per tenant looks for due chats every second. Several processes may do it.

1. Claim the chat that has been due the longest: `replyAt` in the past and no valid `lockedUntil`. The same atomic update sets `lockedUntil` and counts the attempt.
2. Check the tenant again (D58). If it cannot be answered, end the claim: the messages stay stored.
3. Read the chat. Finish what an earlier attempt left (D46): `pending` is sent with the stored text, without calling Haiku (D45); `sending` becomes `unconfirmed` and is not sent.
4. Select the pending messages: the human entries since `pendingSince` that no reply lists in `answers`. If there is none, end the claim.
5. Plan compaction, reserve quota, and compact if planned (section 8). Without quota, end the claim: the messages stay stored (D60). Build the thread: all entries of the chat in conversation order (D31, D68). Call Haiku (D2). Store the assistant entry with `replyTo` (the last pending message), `answers` (all of them) and `delivery = pending`, as a conditional write. If a stored reply already covers one of them, another worker won: check the chat again later.
6. Set `delivery = sending` (conditional from `pending`). Send through the WhatsApp Cloud API. Map the response (D49):
   - 2xx: set `sent`.
   - 429: set `pending`, attempt again later.
   - other 4xx: set `rejected`, alert.
   - 5xx, timeout, or network error after the request was sent: set `unconfirmed`, alert.
7. End the claim. If a message arrived meanwhile, `replyAt` has changed: the chat stays scheduled for it. Otherwise the schedule is removed.

A failure in steps 2 to 6 schedules another attempt one minute later, up to 5 (D30). If the process dies, the claim expires after 5 minutes and another attempt starts from the stored state. Failure to write `sent` after a 2xx leaves `sending`; the next attempt marks it `unconfirmed` and does not resend. The reply was in fact sent, so the state is conservative but no duplicate occurs.

## 3. Ordering and concurrency

- Messages of one chat are stored one at a time, because the FIFO group is the chat (D41). A chat is answered by one worker at a time, because of the claim (D71).
- Messages of different chats and tenants are handled independently. A global limit on simultaneous Haiku calls (`MAX_CONCURRENT_INFERENCES`) is a semaphore. It limits API calls, not local resources.
- The thread is sorted by the Lambda timestamp of the messages, not by read or write order (D31). Each reply goes right after the message it answers (D68).
- Several harness processes may run (D37). No process holds chat state.
- A claim lasts longer than the worst-case attempt (D48). A second attempt while the first is still running would otherwise mark the reply `unconfirmed` by mistake.
- Messages can arrive while a chat is being answered. They are not part of that reply, and compaction must not erase them (section 8).

## 4. Statelessness

- Between messages, the process holds no chat, no dedupe set, no cache, no timer, and no unanswered list (D39, D71).
- Business Context is read per message (D9).
- Connection pools (MongoDB, Anthropic, AWS, WhatsApp) are the only long-lived objects.

## 5. Storage model

One MongoDB document per chat (D33):

```
chats: {
  tenantId, chatId,
  entries: [
    { role: "human", messageId, text, receivedAt },
    { role: "assistant", replyTo: messageId, answers: [messageId], text, receivedAt, delivery: "pending" | "sending" | "sent" | "unconfirmed" | "rejected" }
  ],
  replyAt, pendingSince,      // only while a reply is scheduled (D71)
  lockedUntil, attempts       // only while it is being answered or retried
}
tenants: { tenantId, businessContext }
```

- Human append: conditional on no human entry with the same `messageId` (D42).
- Reply creation: conditional on no assistant entry that answers any of the same messages (D46, D71). `replyTo` is the key of the reply. Replies stored before D71 have no `answers` and are read as answering `replyTo`.
- Reply schedule: set by the human append, claimed and ended by conditional updates. An index on `tenantId` and `replyAt` holds only the scheduled chats.
- Delivery transitions: conditional updates on one assistant entry, from the expected state (D46).
- Compaction: replacement of all entries (section 8), conditional on the number of entries read. No versions.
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
- Runs on a whole chat. The compacted thread replaces all its entries (D20, D33), only if no message arrived since the chat was read. Otherwise the chat is kept, and a later reply compacts it (D71).
- Triggered by size or by a backlog, never by the burst being answered (D66). The burst is kept as it is.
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
  domain/        entities and pure rules (thread order, pending messages, compaction plan, tenant gate). No imports from other layers.
  dtos/          edge validation with zod. Turns untrusted input into domain types.
  repositories/  storage ports (chats, tenants, usage) and their MongoDB adapters. Depends on domain only.
  services/      intake with the gateway, due chat replier, reply flow, reply delivery, compaction, quota. Dependencies come from the constructor.
  controllers/   entry point of each input (SQS body today). Decodes, validates, calls a service.
  index.ts       composition root. Starts nothing.
test/
  support/       test doubles (fake inference, fake summarizer, recording sender). Production adapters live in src/.
```

- Dependencies point inward. `dependency-cruiser` enforces it (`docs/quality.md`).
- `MessageIntakeService` is the intake of section 2. `DueChatReplier` claims and retries, and `ChatReplyService` answers one chat. The SQS poller, the reply loop, the Anthropic adapter, and the fake WhatsApp connector exist; so do the MongoDB adapters. The WhatsApp Cloud API adapter is not written yet.

## 12. Configuration

See `.env.example`. `MAX_CONCURRENT_INFERENCES=4` is the default. `MONGO_URI` is required (D13). `REPLY_DEBOUNCE_SECONDS=10` is the quiet time (D71). The Anthropic timeout, the claim duration and the retries (D30, D48) are constants in `src/main.ts`.
