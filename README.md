# Bun Harness

Chat harness of the WhatsApp chatbot, in Bun + TypeScript. It receives inbound messages from SQS and stores them in MongoDB. Once a chat has been quiet for 10 seconds, it answers all the pending messages with one Claude Haiku reply, sent through the WhatsApp API. It is stateless: everything, including the debounce, is in MongoDB. It is a port of `../harness/` (Rust), which stays as reference.

Decisions: [docs/decisions.md](docs/decisions.md). Architecture: [docs/architecture.md](docs/architecture.md). Quality gate: [docs/quality.md](docs/quality.md).

**Status:** first end-to-end path works: SQS → MongoDB → Haiku → fake WhatsApp (log file). The debounce, tenant gateway, quota of replies and tokens per tenant and per chat, chat compaction, and dead-letter queues are built. Storage is MongoDB (needs `MONGO_URI`); the in-memory repository is for tests only. The WhatsApp connector is a fake that writes to `logs/whatsapp-outbox.log`. Metrics and the real WhatsApp API are not built. See [Status](#status).

## Architecture

### System flow

```
WhatsApp → Lambda → SQS FIFO (one queue per tenant, group = chat) → Bun Harness → Anthropic API (Haiku)
                                                                          ↓
                                                                WhatsApp Cloud API (reply)
```

- **Lambda** (outside this repo): receives the WhatsApp webhook, identifies the tenant and the chat, stamps the message with its timestamp, and publishes to the tenant's queue.
- **SQS FIFO**: one queue per tenant, `MessageGroupId = chatId`. It keeps each chat in order. The message is deleted once it is stored.
- **Harness**: stateless, in two halves that share only MongoDB. The intake stores each message and schedules the reply of its chat. The replier finds the chats that are due, calls Haiku once with the whole thread, stores the reply, sends it, and records its delivery state.

### From message to reply

Full steps in [docs/architecture.md](docs/architecture.md), section 2. In short:

1. The SQS poller (`src/infra/sqs-poller.ts`) receives a message, and the controller validates it with zod. Invalid input goes to a dead-letter queue (D29).
2. `MessageIntakeService` checks the tenant (D59). Not active: discarded. Billing not active: stored without a reply. Otherwise one atomic write stores the message and sets the chat's `replyAt` to 10 seconds from now. Each new message postpones it (D71). The SQS message is then deleted (D25).
3. The reply loop (`src/infra/reply-loop.ts`) looks for due chats every second. `DueChatReplier` claims one, so no other process answers it.
4. `ChatReplyService` finishes any reply left by an interrupted attempt: `pending` is sent from the stored text, `sending` becomes `unconfirmed` and is not sent again (D45, D46).
5. It drops the oldest messages of a chat too large to send (D61), takes the pending messages, and reserves quota of replies and tokens for the tenant and the chat (D74); without quota the messages stay stored without a reply (D60). It calls Haiku with the system prompt of the tenant (D9) and the ordered thread (D31, D68), and stores one reply as `pending`, with the messages it answers.
6. The state moves to `sending`, the reply is sent, and the state becomes `sent`.
7. If the chat is large, Haiku summarizes everything before the last exchange, on the same quota (D73).

A failed attempt is repeated one minute later, up to 5 times (D30). Simplification in this first version: the WhatsApp send is a fake (no HTTP status mapping of D49; a failed send leaves `sending` and is marked `unconfirmed` on the next attempt).

### Layers

```
src/
  domain/        entities and pure rules (chat entries, thread order, compaction plan, tenant gate). Imports nothing from other layers.
  dtos/          edge validation (zod). Turns untrusted input into domain types.
  repositories/  storage ports (chats, reply schedule, tenants, usage) and their MongoDB adapters. Depends on domain only.
  services/      MessageIntakeService (with the gateway), DueChatReplier, ChatReplyService, ReplyDelivery, ChatCompactor, QuotaGuard.
  controllers/   entry point per input (SQS body). Decodes, validates, calls a service.
  infra/         adapters: SQS poller and client, reply loop, Anthropic, fake WhatsApp, log file, environment.
  index.ts       composition root: createHarness(ports) builds the graph. Starts nothing.
test/
  support/       test doubles (fake inference, fake summarizer, recording sender). Production adapters live in src/.
```

Dependencies point inward. `dependency-cruiser` enforces the rules (see [docs/quality.md](docs/quality.md)).

### Ports and adapters

| Port                      | Adapter today                                           | Planned                       |
| ------------------------- | ------------------------------------------------------- | ----------------------------- |
| `ChatHistoryRepository`   | `MongoChatHistoryRepository`                            | —                             |
| `ReplyScheduleRepository` | `MongoReplyScheduleRepository` (debounce, D71)          | —                             |
| `Inference`               | `AnthropicInference` (Messages API, Haiku)              | —                             |
| `Summarizer`              | `AnthropicSummarizer` (compaction, D14)                 | —                             |
| `TenantRepository`        | `MongoTenantRepository` (read only, D56)                | —                             |
| `UsageRepository`         | `MongoUsageRepository` (quota and usage history, D74)   | —                             |
| `ErrorEventRepository`    | `MongoErrorEventRepository` (errors for the panel, D76) | —                             |
| `ReplySender`             | `FakeWhatsappSender` (writes to the log file)           | WhatsApp Cloud API (D16, D49) |
| `QueueClient`             | `AwsSqsQueueClient` (AWS SDK, LocalStack or AWS)        | —                             |

### State

- The harness keeps no chat or dedupe state between messages (D39). Everything is in MongoDB.
- Every read and write is scoped by `tenantId`.
- A stored chat is never edited in place. It changes by appending a message, or by being replaced whole by compaction (D20, D33).

### Storage model

- One MongoDB document per chat, with its entries: human entries (`messageId`, `text`, `receivedAt`) and assistant entries (`replyTo`, `answers`, `text`, `receivedAt`, `delivery`). The system prompt, with the business data, is in the tenant document (D9).
- Human append is a conditional write on `messageId` (D42). No message is answered by two replies, and a reply moves through its `delivery` states with conditional updates (D46).
- While a reply is scheduled, the document also has `replyAt`, `pendingSince`, `lockedUntil` and `attempts` (D71). `usage` is what the chat used of its quota (D74).
- The usage of each tenant is in `tenant_usage`, and the history per chat and day in `usage_history`. A separate admin panel will read them: the format is in [docs/tenants.md](docs/tenants.md), section 3.
- Compaction replaces the entries it read and keeps the ones that arrived meanwhile (D73). There are no versions.

### Configuration

- Read by `src/main.ts`: `MONGO_URI` and `ANTHROPIC_API_KEY` (required), `ANTHROPIC_MODEL`, `SQS_ENDPOINT`, `AWS_REGION`, `WHATSAPP_LOG_FILE`, `REPLY_DEBOUNCE_SECONDS`, `QUOTA_REPLIES_PER_DAY`, `_WEEK` and `_MONTH`, `QUOTA_TOKENS_PER_DAY`, `_WEEK` and `_MONTH`, `QUOTA_CHAT_PERCENT` (D74), `COMPACTION_THRESHOLD_BYTES`, `PROMPT_MAX_BYTES` (D73).
- In `.env.example` but not read by code yet: the WhatsApp Cloud API values, `MAX_CONCURRENT_INFERENCES`, `METRICS_PORT`.

### Open decisions that affect the architecture

Full list in [docs/decisions.md](docs/decisions.md). The ones that most affect the design:

- **D46**: no duplicate reply. A crash or timeout between `sending` and `sent` leaves the reply `unconfirmed` (not sent again) and alerted.
- **D47**: MongoDB document size limit (16 MB) for a chat document.
- **D17**: quality gate and CI platform.

Items marked **Open** must not be implemented as decided.

## Local development (LocalStack / SQS FIFO)

1. Copy `.env.example` to `.env` and adjust the variables. `MONGO_URI` is a MongoDB Atlas cluster: only SQS runs locally.
2. Start LocalStack:

   ```bash
   docker compose up -d
   ```

3. Follow the startup:

   ```bash
   docker compose logs -f localstack
   ```

4. List the queues:

   ```bash
   docker compose exec localstack awslocal sqs list-queues
   ```

5. Stop LocalStack:

   ```bash
   docker compose down
   ```

The setup creates three FIFO queues, one per tenant: `harness-client-a.fifo`, `harness-client-b.fifo`, and `harness-client-c.fifo`.

## Scripts

```bash
bun install          # also installs the lefthook hooks (prepare)
bun run start        # runs src/main.ts: polls the SQS queues and answers messages (needs ANTHROPIC_API_KEY)
bun run check        # full gate: format, lint, typecheck, deps, dead code, duplication, tests + coverage
```

Individual scripts: `lint`, `format:check`, `typecheck`, `deps:check`, `dead:check`, `dup:check`, `test`, `test:coverage`. Rules and limits in [docs/quality.md](docs/quality.md).

`secrets:check` (gitleaks) exists but is not part of `check`, because gitleaks is not installed yet.

## Status

### Done

- Local infrastructure: LocalStack with three SQS FIFO queues (`docker-compose.yml`, `localstack/init`).
- Quality gate: `bun run check` passes (format, lint, typecheck, layer rules, dead code, duplication, tests with coverage). The MongoDB adapter tests use the MongoDB Atlas cluster of `MONGO_URI`, each file in its own `harness_test_*` database, dropped at the end; without `MONGO_URI` they are skipped and the coverage step fails.
- Edge validation of inbound messages (`src/dtos/inbound-message.dto.ts`): tenant, chat, message id, timestamp (epoch seconds), type (text when absent), text up to 4096 characters, not blank. Media can have no text. Invalid input is rejected.
- Fixed reply to audio, image, sticker and video, inside the quota (D75). It works once the Lambda sends `type`.
- Debounce stored in the chat document, with claims and retries (D71, D30), tested against MongoDB.
- `ChatReplyService` with stored replies and delivery states (D45, D46), tested with fakes.
- `ChatHistoryRepository`, `Inference`, `ReplySender`, and `QueueClient` ports, with the adapters listed above.
- SQS poller, Anthropic adapter, fake WhatsApp connector writing to a log file (dependency injection in `src/main.ts`).
- `SqsMessageController`: decodes and validates a message body and hands it to the service.
- MongoDB adapters for chats, tenants, and usage, with atomic appends (D42) and an atomic quota counter (D58).
- Tenant gateway (D59, in `MessageIntakeService`), quota of replies and tokens per day, week and month, per tenant and per chat (D58, D62, D74), compaction with a forced cut (D14, D61, D73).
- Dead-letter queues for invalid messages and for messages that could not be stored 5 times (D29, D30).
- Error events for the admin panel in `error_events`, kept for 30 days (D76).
- Composition root `createHarness(ports)`.

### Not built yet

- Time zone per tenant (today: America/Sao_Paulo for all).
- WhatsApp Cloud API send and its error handling (D16, D49).
- Concurrency limit for inference (`MAX_CONCURRENT_INFERENCES`).
- Alarm on messages in the dead-letter queue and on given up replies (D30). Today nobody is notified: given up replies are logged as `reply-failed` and shown in the panel (D76).
- Prometheus metrics endpoint (`METRICS_PORT`).
- Logger (`docs/quality.md` requires one; `console` is forbidden in `src/`).
- A quota per tenant plan: today all tenants have the same limits (D74). OpenAI fallback (D11). Reading the content of media (out of scope, D10).
- CI (Q5) and gitleaks (installed later).
- Verification of the Lambda field list against the Lambda (D15).
