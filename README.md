# Bun Harness

Chat harness of the WhatsApp chatbot, in Bun + TypeScript. It receives inbound messages from SQS, reads the chat from MongoDB, answers each message with Claude Haiku, and replies through the WhatsApp API. It is stateless: nothing stays in process memory after a message is handled. It is a port of `../harness/` (Rust), which stays as reference.

Decisions: [docs/decisions.md](docs/decisions.md). Architecture: [docs/architecture.md](docs/architecture.md). Quality gate: [docs/quality.md](docs/quality.md).

**Status:** first end-to-end path works: SQS → service → Haiku → fake WhatsApp (log file). Storage is MongoDB (`MongoChatHistoryRepository`, needs `MONGO_URI`); the in-memory repository is for tests only. The WhatsApp connector is a fake that writes to `logs/whatsapp-outbox.log`. Compaction, metrics, and the real WhatsApp API are not built. See [Status](#status).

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
3. The service reads the chat document from MongoDB.
4. If a reply already exists for this inbound `messageId`, its delivery state decides: `sent`, `unconfirmed`, and `rejected` are acknowledged; `sending` becomes `unconfirmed` and is not sent again; `pending` is sent from the stored text, without calling Haiku (D45, D46).
5. Otherwise the human entry is appended if absent, Haiku is called with the system prompt and the sorted thread (D31), and the reply is stored as `pending` (keyed by `replyTo = messageId`).
6. The state moves to `sending`, the reply is sent, the state becomes `sent`, and only then the SQS message is acknowledged.

Simplifications in this first version: the WhatsApp send is a fake (no HTTP status mapping of D49; a failed send leaves `sending` and is marked `unconfirmed` on redelivery), and a message that fails validation is removed instead of moved to a dead-letter queue (D29). Each message gets its own reply. There is no debounce and no batching (D40).

### Layers

```
src/
  domain/        entities and value types (ChatMessage, InboundMessage). Imports nothing from other layers.
  dtos/          edge validation (zod). Turns untrusted input into domain types.
  repositories/  storage port (ChatHistoryRepository). The MongoDB adapter goes here. Depends on domain only.
  services/      message handling (ChatMessageService) and the ThreadDispatcher port. Dependencies come from the constructor.
  controllers/   entry point per input (SQS body). Decodes, validates, calls a service.
  index.ts       composition root: createHarness(ports) builds the graph. Starts nothing.
test/
  support/       test doubles (in-memory repository, recording dispatcher). Production adapters live in src/.
```

Dependencies point inward. `dependency-cruiser` enforces the rules (see [docs/quality.md](docs/quality.md)).

### Ports and adapters

| Port                    | Adapter today                                             | Planned                       |
| ----------------------- | --------------------------------------------------------- | ----------------------------- |
| `ChatHistoryRepository` | `MongoChatHistoryRepository` (system prompt still mocked) | MongoDB (D13)                 |
| `Inference`             | `AnthropicInference` (Messages API, Haiku)                | —                             |
| `ReplySender`           | `FakeWhatsappSender` (writes to the log file)             | WhatsApp Cloud API (D16, D49) |
| `QueueClient`           | `AwsSqsQueueClient` (AWS SDK, LocalStack or AWS)          | —                             |

### State

- The harness keeps no chat or dedupe state between messages (D39). Everything is in MongoDB.
- Every read and write is scoped by `tenantId`.
- A stored chat is never edited in place. It changes by appending a message, or by being replaced whole by compaction (D20, D33).

### Storage model (planned)

- One MongoDB document per chat, with its entries: human entries (`messageId`, `text`, `receivedAt`) and assistant entries (`replyTo`, `text`, `receivedAt`, `delivery`). One Business Context document per tenant (D33).
- Human append is a conditional write on `messageId` (D42). A reply is created once per `replyTo` and moves through its `delivery` states with conditional updates (D46).
- Compaction replaces the whole chat document. There are no versions.

### Configuration

- Fixed in `src/index.ts`: none. The service has no tuning parameters.
- `.env.example` lists the planned variables (Anthropic, WhatsApp, Mongo, SQS, inference limit, metrics port). Only the SQS values are used by the local setup; the others are not read by code yet.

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
- Quality gate: `bun run check` passes (format, lint, typecheck, layer rules, dead code, duplication, 19 tests, 100% coverage on `src/`).
- Edge validation of inbound messages (`src/dtos/inbound-message.dto.ts`): tenant, chat, message id, timestamp (epoch seconds), text up to 4096 characters, not blank. Invalid input is rejected.
- `ChatMessageService` with stored replies and delivery states (D45, D46), tested with fakes.
- `ChatHistoryRepository`, `Inference`, `ReplySender`, and `QueueClient` ports, with the adapters listed above.
- SQS poller, Anthropic adapter, fake WhatsApp connector writing to a log file (dependency injection in `src/main.ts`).
- `SqsMessageController`: decodes and validates a message body and hands it to the service.
- Composition root `createHarness(ports)`.

### Not built yet

- MongoDB repository adapter (D13), with atomic `appendIfAbsent` (D42). Tenant system prompt and Business Context read from storage (today: a constant mock).
- Token budget and thread trimming for inference.
- WhatsApp Cloud API send and its error handling (D16, D49).
- Concurrency limit for inference (`MAX_CONCURRENT_INFERENCES`).
- Dead-letter queue for invalid messages (D29).
- Visibility timeout and client timeouts (D48). Redrive policy and dead-letter queues (D29, D30).
- Compaction module (D14, D26, D35), including the size check.
- Redelivery cap and dead-letter queue (D30); handling of rejected messages (D29).
- Prometheus metrics endpoint (`METRICS_PORT`).
- Logger (`docs/quality.md` requires one; `console` is forbidden in `src/`).
- Daily limit per tenant (D12). OpenAI fallback (D11). Media (out of scope, D10).
- CI (Q5) and gitleaks (installed later).
- Verification of the Lambda field list against the Lambda (D15).
