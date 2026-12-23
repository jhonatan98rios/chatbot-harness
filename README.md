# Bun Harness

Chat harness of the WhatsApp chatbot, in Bun + TypeScript. It receives inbound messages from SQS, reads the chat from MongoDB, answers each message with Claude Haiku, and replies through the WhatsApp API. It is stateless: nothing stays in process memory after a message is handled. It is a port of `../harness/` (Rust), which stays as reference.

Decisions: [docs/decisions.md](docs/decisions.md). Architecture: [docs/architecture.md](docs/architecture.md). Quality gate: [docs/quality.md](docs/quality.md).

**Status:** first end-to-end path works: SQS → service → Haiku → fake WhatsApp (log file). The tenant gateway, token quota, chat compaction, and dead-letter queues are built. Storage is MongoDB (needs `MONGO_URI`); the in-memory repository is for tests only. The WhatsApp connector is a fake that writes to `logs/whatsapp-outbox.log`. Metrics and the real WhatsApp API are not built. See [Status](#status).

## Architecture

### System flow

```
WhatsApp → Lambda → SQS FIFO (one queue per tenant, group = chat) → Bun Harness → Anthropic API (Haiku)
                                                                          ↓
                                                                WhatsApp Cloud API (reply)
```

- **Lambda** (outside this repo): receives the WhatsApp webhook, identifies the tenant and the chat, stamps the message with its timestamp, and publishes to the tenant's queue.
- **SQS FIFO**: one queue per tenant, `MessageGroupId = chatId`. One message per chat is in flight at a time. The message is deleted only after its reply is sent.
- **Harness**: stateless. Reads the chat from MongoDB, stores the human entry, calls Haiku once with the whole thread, stores the reply, sends it, records its delivery state, and deletes the SQS message only when the reply is final.

### Handling one message

Full steps in [docs/architecture.md](docs/architecture.md), section 2. In short:

1. The SQS poller (`src/infra/sqs-poller.ts`) receives a message.
2. The controller validates the body with zod. Invalid input goes to a dead-letter queue (D29).
3. The gateway checks the tenant (D59). Not active: discarded. Billing not active: stored without a reply. Otherwise the service reads the chat document from MongoDB.
4. If a reply already exists for this inbound `messageId`, its delivery state decides: `sent`, `unconfirmed`, and `rejected` are acknowledged; `sending` becomes `unconfirmed` and is not sent again; `pending` is sent from the stored text, without calling Haiku (D45, D46).
5. Otherwise the human entry is appended if absent. Compaction is planned and quota is reserved for the resulting size (D67); without quota the message stays stored without a reply (D60). The chat is compacted if planned, Haiku is called with the system prompt and the ordered thread (D31, D68), and the reply is stored as `pending` (keyed by `replyTo = messageId`).
6. The state moves to `sending`, the reply is sent, the state becomes `sent`, and only then the SQS message is acknowledged.

Simplifications in this first version: the WhatsApp send is a fake (no HTTP status mapping of D49; a failed send leaves `sending` and is marked `unconfirmed` on redelivery). Each message gets its own reply. There is no debounce and no batching (D40).

### Layers

```
src/
  domain/        entities and pure rules (chat entries, thread order, compaction plan, tenant gate). Imports nothing from other layers.
  dtos/          edge validation (zod). Turns untrusted input into domain types.
  repositories/  storage ports (chats, tenants, usage) and their MongoDB adapters. Depends on domain only.
  services/      gateway (TenantGatedService), message flow (ChatMessageService), ReplyDelivery, ChatCompactor, QuotaGuard.
  controllers/   entry point per input (SQS body). Decodes, validates, calls a service.
  infra/         adapters: SQS poller and client, Anthropic, fake WhatsApp, log file, environment.
  index.ts       composition root: createHarness(ports) builds the graph. Starts nothing.
test/
  support/       test doubles (fake inference, fake summarizer, recording sender). Production adapters live in src/.
```

Dependencies point inward. `dependency-cruiser` enforces the rules (see [docs/quality.md](docs/quality.md)).

### Ports and adapters

| Port                    | Adapter today                                             | Planned                       |
| ----------------------- | --------------------------------------------------------- | ----------------------------- |
| `ChatHistoryRepository` | `MongoChatHistoryRepository` (system prompt still mocked) | MongoDB (D13)                 |
| `Inference`             | `AnthropicInference` (Messages API, Haiku)                | —                             |
| `Summarizer`            | `AnthropicSummarizer` (compaction, D14)                   | —                             |
| `TenantRepository`      | `MongoTenantRepository` (read only, D56)                  | —                             |
| `UsageRepository`       | `MongoUsageRepository` (quota counter, D58)               | —                             |
| `ReplySender`           | `FakeWhatsappSender` (writes to the log file)             | WhatsApp Cloud API (D16, D49) |
| `QueueClient`           | `AwsSqsQueueClient` (AWS SDK, LocalStack or AWS)          | —                             |

### State

- The harness keeps no chat or dedupe state between messages (D39). Everything is in MongoDB.
- Every read and write is scoped by `tenantId`.
- A stored chat is never edited in place. It changes by appending a message, or by being replaced whole by compaction (D20, D33).

### Storage model

- One MongoDB document per chat, with its entries: human entries (`messageId`, `text`, `receivedAt`) and assistant entries (`replyTo`, `text`, `receivedAt`, `delivery`). One Business Context document per tenant (D33).
- Human append is a conditional write on `messageId` (D42). A reply is created once per `replyTo` and moves through its `delivery` states with conditional updates (D46).
- Compaction replaces the whole chat document. There are no versions.

### Configuration

- Read by `src/main.ts`: `MONGO_URI` and `ANTHROPIC_API_KEY` (required), `ANTHROPIC_MODEL`, `SQS_ENDPOINT`, `AWS_REGION`, `WHATSAPP_LOG_FILE`, `QUOTA_TOKENS_PER_PERIOD`, `COMPACTION_THRESHOLD_BYTES`, `COMPACTION_MAX_ENTRIES`. The last three have placeholder defaults until the owner sets them (D12, D35, D61).
- In `.env.example` but not read by code yet: the WhatsApp Cloud API values, `MAX_CONCURRENT_INFERENCES`, `METRICS_PORT`.

### Open decisions that affect the architecture

Full list in [docs/decisions.md](docs/decisions.md). The ones that most affect the design:

- **D46**: no duplicate reply. A crash or timeout between `sending` and `sent` leaves the reply `unconfirmed` (not sent again) and alerted.
- **D35**: compaction threshold number (the trigger is the byte size of the chat document).
- **D47**: MongoDB document size limit (16 MB) for a chat document.
- **D12**: daily limit (unit decided: tokens per tenant per day; storage, reset, and behavior open).
- **D17**: quality gate and CI platform.

Items marked **Open** must not be implemented as decided.

## Local development (LocalStack / SQS FIFO)

1. Copy `.env.example` to `.env` and adjust the variables.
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
- Quality gate: `bun run check` passes (format, lint, typecheck, layer rules, dead code, duplication, tests with coverage). The MongoDB adapter tests run only with `MONGO_TEST_URI` set to a disposable server; without it they are skipped and the coverage step fails.
- Edge validation of inbound messages (`src/dtos/inbound-message.dto.ts`): tenant, chat, message id, timestamp (epoch seconds), text up to 4096 characters, not blank. Invalid input is rejected.
- `ChatMessageService` with stored replies and delivery states (D45, D46), tested with fakes.
- `ChatHistoryRepository`, `Inference`, `ReplySender`, and `QueueClient` ports, with the adapters listed above.
- SQS poller, Anthropic adapter, fake WhatsApp connector writing to a log file (dependency injection in `src/main.ts`).
- `SqsMessageController`: decodes and validates a message body and hands it to the service.
- MongoDB adapters for chats, tenants, and usage, with atomic appends (D42) and an atomic quota counter (D58).
- Tenant gateway (D59), token quota (D58, D62, D67), compaction with a forced cut (D14, D61, D66, D69).
- Dead-letter queues for invalid messages and for messages that fail 5 times (D29, D30).
- Composition root `createHarness(ports)`.

### Not built yet

- Tenant system prompt and Business Context read from storage (today: a constant mock).
- Token budget of the model context window.
- WhatsApp Cloud API send and its error handling (D16, D49).
- Concurrency limit for inference (`MAX_CONCURRENT_INFERENCES`).
- Visibility timeout and client timeouts (D48). The compaction call adds to the worst-case handling time.
- Alarm on messages in the dead-letter queue (D30).
- Prometheus metrics endpoint (`METRICS_PORT`).
- Logger (`docs/quality.md` requires one; `console` is forbidden in `src/`).
- Real quota values (D12). OpenAI fallback (D11). Media (out of scope, D10).
- CI (Q5) and gitleaks (installed later).
- Verification of the Lambda field list against the Lambda (D15).
