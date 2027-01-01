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
5. If the prompt is above its cap, drop the oldest messages of the chat (section 8). Reserve quota for the call, one reply and its tokens, for the tenant and for the chat (D74). Without quota, end the claim: the messages stay stored (D60). Build the thread: all entries of the chat in conversation order (D31, D68). Call Haiku (D2). Store the assistant entry with `replyTo` (the last pending message), `answers` (all of them) and `delivery = pending`, as a conditional write. If a stored reply already covers one of them, another worker won: check the chat again later.
6. Set `delivery = sending` (conditional from `pending`). Send through the WhatsApp Cloud API. Map the response (D49):
   - 2xx: set `sent`.
   - 429: set `pending`, attempt again later.
   - other 4xx: set `rejected`, alert.
   - 5xx, timeout, or network error after the request was sent: set `unconfirmed`, alert.
7. Compact the chat if it is large (section 8). The customer already has the reply.
8. End the claim. If a message arrived meanwhile, `replyAt` has changed: the chat stays scheduled for it. Otherwise the schedule is removed.

A failure in steps 2 to 7 schedules another attempt one minute later, up to 5 (D30). If the process dies, the claim expires after 5 minutes and another attempt starts from the stored state. Failure to write `sent` after a 2xx leaves `sending`; the next attempt marks it `unconfirmed` and does not resend. The reply was in fact sent, so the state is conservative but no duplicate occurs.

## 3. Ordering and concurrency

- Messages of one chat are stored one at a time, because the FIFO group is the chat (D41). A chat is answered by one worker at a time, because of the claim (D71).
- Messages of different chats and tenants are handled independently. A global limit on simultaneous Haiku calls (`MAX_CONCURRENT_INFERENCES`) is a semaphore. It limits API calls, not local resources.
- The thread is sorted by the Lambda timestamp of the messages, not by read or write order (D31). Each reply goes right after the message it answers (D68).
- Several harness processes may run (D37). No process holds chat state.
- A claim lasts longer than the worst-case attempt (D48). A second attempt while the first is still running would otherwise mark the reply `unconfirmed` by mistake.
- Messages can arrive while a chat is being answered. They are not part of that reply, and compaction must not erase them (section 8).

## 4. Statelessness

- Between messages, the process holds no chat, no dedupe set, no cache, no timer, and no unanswered list (D39, D71).
- The system prompt, with the Business Context, is read per reply (D9).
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
  lockedUntil, attempts,      // only while it is being answered or retried
  usage                       // what the chat used of its quota (tenants.md §3)
}
tenants: { tenantId, systemPrompt, ... }   // written by the admin system (tenants.md §2)
```

- Human append: conditional on no human entry with the same `messageId` (D42).
- Reply creation: conditional on no assistant entry that answers any of the same messages (D46, D71). `replyTo` is the key of the reply. Replies stored before D71 have no `answers` and are read as answering `replyTo`.
- Reply schedule: set by the human append, claimed and ended by conditional updates. An index on `tenantId` and `replyAt` holds only the scheduled chats.
- Delivery transitions: conditional updates on one assistant entry, from the expected state (D46).
- Cut and compaction: replacement of the entries read (section 8), conditional on the last of them being in its place. Entries appended meanwhile are kept. No versions.
- Quota: conditional update of the counters of the chat (`usage`) and of the tenant (`tenant_usage`). A history per chat and day is in `usage_history` (D74).
- Error events: one counter per tenant, hour, code and chat in `error_events` (D76).
- Every query and update includes `tenantId`.

## 6. Payload

Order: system prompt of the tenant, with its Business Context + whole thread in conversation order (D31, D68). Assistant entries are sent as assistant turns.

Token budget: `context_window - system_prompt - business_context - thread - reserved_output - margin`. Exact Haiku window values are not defined here yet.

## 7. Business Context

- One per tenant, inside `systemPrompt` of its tenant document (tenants.md §2). Read for each reply, with the check of the tenant (D9, D58).
- Never copied into chat documents and never compacted.
- An update takes effect on the next reply, with no restart.
- A blank `systemPrompt` is a failure, not an empty prompt: the chat is not answered, and the attempt is retried (D30).

## 8. Compaction

Two separate steps keep a chat small, and with it the cost of each call (D73):

- **Cut, before the reply.** When the system prompt and the chat are above `PROMPT_MAX_BYTES`, the oldest messages are dropped, with no model call. This also keeps the prompt under the 100,000 tokens where Haiku gets five times more expensive. The earlier summary and the newest message are always kept.
- **Compaction, after the reply is sent.** When the entries older than the messages just answered are above `COMPACTION_THRESHOLD_BYTES`, Haiku summarizes them, the earlier summary included. The last exchange is kept as it is.

Rules:

- A separate module (D26). The result replaces the entries that were read (D20, D33). Messages that arrived meanwhile are kept after them.
- Accepted only if the new thread is strictly smaller by the project's metric.
- A summary consumes the quota of tokens of the tenant and of the chat (D74), but no reply. Without quota it does not run.
- If the summary fails, the chat is kept, and the next reply tries again (D14). The cut bounds how much it can grow.
- What is lost: messages cut before they were ever summarized. It takes a chat that grows from the threshold to the cap with no accepted summary, for example in a flood or without quota.
- Code: `domain/compaction-plan.ts` decides, `services/chat-compactor.ts` runs it, `services/quota-guard.ts` holds the reservation.
- Document size handling for chats that are never answered (D47) is open.

## 9. Media

The harness does not open media. It answers audio, images, stickers and videos with a fixed notice asking for text, or lets the model answer the caption (D75).

Processing the files is out of initial scope (D10). When it enters: S3 references in the chat, binaries downloaded only for inference, with concurrency and size limits.

## 10. Observability

Prometheus metrics at `GET /metrics` (`METRICS_PORT`, default 8081). A bind failure disables only observability, never processing.

Initial suggestion (to be confirmed):

| Metric                               | Type      | Labels                  |
| ------------------------------------ | --------- | ----------------------- |
| `inference_requests_total`           | counter   | `result`                |
| `inference_request_duration_seconds` | histogram | —                       |
| `inference_in_flight`                | gauge     | —                       |
| `messages_handled_total`             | counter   | `tenant_id`, `outcome`  |
| `replies_by_delivery_total`          | counter   | `tenant_id`, `delivery` |
| `chat_compaction_total`              | counter   | `tenant_id`, `result`   |
| `tenant_daily_usage`                 | gauge     | `tenant_id` (D74)       |

`unconfirmed`, `rejected`, and dead-letter queue depth are alerted. Never use message content as a label.

Errors that a tenant or the owner must know about are also counted in `error_events`, with an expiry of 30 days, for the admin panel (D76). The format and the codes are in tenants.md §3.

## 11. Code layout

```
src/
  domain/        entities and pure rules (thread order, pending messages, compaction plan, tenant gate). No imports from other layers.
  dtos/          edge validation with zod. Turns untrusted input into domain types.
  repositories/  storage ports (chats, tenants, usage, error events) and their MongoDB adapters. Depends on domain only.
  services/      intake with the gateway, due chat replier, reply flow, reply delivery, compaction, quota. Dependencies come from the constructor.
  controllers/   entry point of each input (SQS body today). Decodes, validates, calls a service.
  index.ts       composition root. Starts nothing.
test/
  support/       test doubles (fake inference, fake summarizer, recording sender). Production adapters live in src/.
```

- Dependencies point inward. `dependency-cruiser` enforces it (`docs/quality.md`).
- `MessageIntakeService` is the intake of section 2. `DueChatReplier` claims and retries, and `ChatReplyService` answers one chat. The SQS poller, the reply loop, the Anthropic adapter, and the fake WhatsApp connector exist; so do the MongoDB adapters. The WhatsApp Cloud API adapter is not written yet.

## 12. Configuration

See `.env.example`. `MAX_CONCURRENT_INFERENCES=4` is the default. `MONGO_URI` is required (D13). `REPLY_DEBOUNCE_SECONDS=10` is the quiet time (D71). `QUOTA_REPLIES_PER_*`, `QUOTA_TOKENS_PER_*` and `QUOTA_CHAT_PERCENT` are the quota (D74). `COMPACTION_THRESHOLD_BYTES` must be below `PROMPT_MAX_BYTES`, or the harness does not start (D73). The Anthropic timeout, the claim duration and the retries (D30, D48) are constants in `src/main.ts`.
