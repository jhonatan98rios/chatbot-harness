# Tenants in the Bun Harness

Scope of tenant handling in this repository. Decisions D50, D51, D55–D62, D72, and D73 in `decisions.md` apply.

## 1. Scope

The harness handles inference only. It does not manage accounts, authentication, sessions, billing, or provisioning. Those belong to a separate Next.js admin system (Auth0 for identity, Stripe for payments), which is the only writer of tenant documents.

The harness keeps:

- Tenant data needed for inference.
- Chat data (existing `chats` collection).
- Billing status, read only.
- Usage quota, enforced before each Haiku call.

The harness does not keep: `users`, `tenant_memberships`, sessions, Stripe identifiers, fiscal data, or any tenant admin endpoint.

## 2. Tenant Document

Collection: `tenants`. Written by the admin system. Read by the harness.

| Field                 | Type   | Notes                                                                                                      |
| --------------------- | ------ | ---------------------------------------------------------------------------------------------------------- |
| `_id` / `tenantId`    | string | Primary identifier. Scopes every other document.                                                           |
| `slug`                | string | Unique. Immutable (D50). Used in the queue name.                                                           |
| `status`              | enum   | `provisioning`, `active`, and others owned by the admin system. The harness processes only `active` (D59). |
| `billingStatus`       | enum   | Written by the admin system from Stripe. The harness processes only `active` (D58).                        |
| `systemPrompt`        | string | AI configuration.                                                                                          |
| `systemPromptVersion` | number |                                                                                                            |
| `queueUrl`            | string | SQS FIFO queue of the tenant (D51).                                                                        |
| `queueArn`            | string |                                                                                                            |
| `updatedAt`           | date   |                                                                                                            |

Tenant configuration must not be duplicated across services.

## 3. Usage Quota

Two counters limit each Haiku call, replies and summaries alike (D72, D73). Both are written only by the harness, and both start again each day in the tenant's time zone.

| Counter    | Where                                                    | Limit                                                 |
| ---------- | -------------------------------------------------------- | ----------------------------------------------------- |
| The tenant | `usage` collection, one document per tenant and day      | `QUOTA_TOKENS_PER_DAY`                                |
| Each chat  | `usage: { period, consumed }` in the chat's own document | `QUOTA_CHAT_PERCENT` of the limit of the whole tenant |

- The unit is the price of one Haiku input token. An output token counts as 5. The prompt cap (D61) keeps every call in the price range where this holds.
- Before a call: one conditional update per counter, which increments it only if it stays under the limit. The reservation is the estimated input (UTF-8 bytes / 3) plus the output limit. If either counter refuses, there is no call: a message stays stored without a reply (D59), and a chat is not summarized.
- After the response: both counters are corrected to the actual usage. The estimate can be low for dense text, so a day can end above the limit by part of one call.
- If the call fails and reports no usage, the reservation is returned (D62). A call that was billed stays charged, even if its result cannot be used.
- The limits are the same for every tenant. They come from the environment, not from the tenant document.

## 4. Chats

Unchanged from the architecture. Every chat document has `tenantId`. Every query includes `tenantId` (D55, `docs/architecture.md`).

## 5. Queue and Runtime

- The admin system creates the tenant's FIFO queue on LocalStack in development (D57). The name is derived from `slug`. Creation is idempotent.
- Each main queue `harness-<slug>.fifo` has a dead-letter queue `harness-<slug>-dlq.fifo`, created with it (FIFO). The main queue's redrive policy sends a message to the dead-letter queue after 5 receives without deletion (D30). The harness derives the dead-letter URL from the main queue URL and does not store it in the tenant document.
- Until the admin system exists, a seed tenant document points `queueUrl` at a queue already created by the LocalStack init script (e.g. `harness-client-a.fifo`). The harness does not create queues.
- At startup the harness reads tenants with a `queueUrl` and runs one poller and one reply loop per tenant (D71). The Lambda publishes for every tenant, so the gateway (§6) decides per message.
- Every message is processed in the context of its tenant. Rules for retries are in D25, D30, D45, and D46.

## 6. Blocked Messages

The Lambda publishes every message. The harness gateway runs first (D59):

- Tenant not `active`: discard. Acknowledge, store nothing, no reply.
- `billingStatus` not `active`, or quota exhausted: persist the message in MongoDB, no Haiku call, no reply, no compaction. Acknowledge. The next message from the chat with quota gets a reply to the whole thread (D60), without its oldest messages if it is too large (D61). The quota can be that of the tenant or that of the chat (D72).
- Invalid messages (not JSON, failed contract, or a `tenantId` that does not match the queue's tenant) are copied to the dead-letter queue and then deleted from the main queue. They are not retried (D29).
- A message that could not be stored (MongoDB error) is not acknowledged. SQS redelivers it. After 5 receives the redrive policy moves it to the dead-letter queue (D30).
- Errors while answering (MongoDB, Haiku, WhatsApp) are retried from the chat document, up to 5 attempts, and then logged (D30, D71). They never reach the dead-letter queue. The DLQ is not used for gateway outcomes.

## 7. Isolation

Tenant rules from the architecture still apply: every tenant-owned document carries `tenantId`, every query includes it, and tenant identity comes from the queue the message arrived on, never from message content alone.

## 8. Out of Scope for the Harness

Login, sessions, Auth0, users, memberships and roles, account creation, provisioning workflow, Stripe integration and webhooks, fiscal data, invitations, admin UI. These live in the Next.js admin system.
