# Tenants in the Bun Harness

Scope of tenant handling in this repository. Decisions D50, D51, D55–D62, and D72–D74 in `decisions.md` apply.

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
| `systemPrompt`        | string | Everything the model knows about the business. Read for each reply (D9). Sent and charged on every call.   |
| `systemPromptVersion` | number |                                                                                                            |
| `queueUrl`            | string | SQS FIFO queue of the tenant (D51).                                                                        |
| `queueArn`            | string |                                                                                                            |
| `updatedAt`           | date   |                                                                                                            |

Tenant configuration must not be duplicated across services.

## 3. Usage Quota

Every Haiku call, for a reply or a summary, is limited by the quota of its tenant and of its chat (D72, D73, D74).

| Meter   | Counts                                                                                | Day       | Week      | Month      |
| ------- | ------------------------------------------------------------------------------------- | --------- | --------- | ---------- |
| Replies | Replies generated, media notices (D75) included. Meta charges for each one delivered. | 70        | 350       | 1,500      |
| Tokens  | Price of the calls, in Haiku input tokens. An output token is 5.                      | 1,400,000 | 7,000,000 | 30,000,000 |

- All limits apply at the same time. A chat has 30% of each one (`QUOTA_CHAT_PERCENT`).
- The day, the week (from Monday) and the month follow the tenant's time zone.
- Before a call: one conditional update for the chat and one for the tenant, each adding to its three windows only if all of them stay under the limit. The reservation is one reply, plus the estimated input (UTF-8 bytes / 3) and the output limit. If either refuses, there is no call: a message stays stored without a reply (D59), and a chat is not summarized.
- After the call: the counters are corrected to the actual usage. The estimate can be low for dense text, so a window can end above its limit by part of one call.
- If the call fails and reports no usage, the reservation is returned (D62). A call that was billed keeps its tokens charged, even if its result cannot be used.
- The limits are the same for every tenant. They come from the environment, not from the tenant document.

### Data for the admin panel

The panel is a separate Next.js application. It is not part of this repository, and the harness has no page or API for it. The harness writes the data below to MongoDB, and the panel only reads it.

`tenant_usage`, one document per tenant. The harness writes `limits` when it starts, and `day`, `week` and `month` from the first call:

```
{
  tenantId,
  limits: { day: { replies, tokens }, week: { replies, tokens }, month: { replies, tokens } },
  day:   { period: "2026-12-24", replies, tokens },
  week:  { period: "2026-12-21", replies, tokens },   // the Monday it starts on
  month: { period: "2026-12",    replies, tokens },
  updatedAt                                           // date
}
```

`chats`, field `usage`: the same fields for each chat, without `tenantId`. Its `limits` are the ones of the chat.

`usage_history`, one document per chat and day, deleted after 366 days:

```
{ tenantId, chatId, day: "2026-12-24", replies, refused, tokens, inputTokens, outputTokens, createdAt }
```

- `refused`: times the chat was due for a reply and there was no quota.
- `inputTokens` and `outputTokens`: as billed by Anthropic, to compute the real cost with the prices of the day.

`error_events`, what went wrong (D76). One document per tenant, hour, code and chat, deleted 30 days after `lastSeenAt`:

```
{
  tenantId,
  hour: "2026-12-24T15",                              // UTC
  code, chatId,                                       // chatId is null when the error is not of one chat
  severity: "warning" | "error",
  source: "harness",
  count,
  firstSeenAt, lastSeenAt, expiresAt                  // dates
}
```

| Code                       | Severity  | When                                                                        |
| -------------------------- | --------- | --------------------------------------------------------------------------- |
| `quota_exhausted`          | `warning` | A chat was due for a reply and there was no quota.                          |
| `reply_unconfirmed`        | `warning` | The send was interrupted or failed. The reply may not have arrived (D46).   |
| `reply_attempts_exhausted` | `error`   | Every attempt to reply failed (D30).                                        |
| `invalid_message`          | `error`   | A queue message was invalid and went to the dead-letter queue (D29).        |
| `invalid_tenant`           | `error`   | The tenant document was invalid when the harness started. It is not served. |

The last two are for the owner of the system, not for the client: the client cannot fix them.

Rules for the reader:

- **To show usage, add up `usage_history`.** It has only what was billed. The week starts on Monday, and the days are in the time zone of the tenant.
- `day`, `week` and `month` are the counters that enforce the quota, not a report. They include the reservations of running calls, and keep the reservation of a call whose process stopped. They are reset only by the next call: if `period` is not the current one, the value is zero.
- Read the limits from `limits`. They are updated when the harness starts.
- When listing chats, leave out `entries`: it holds the conversation.
- Every query includes `tenantId` (§7).

## 4. Chats

Unchanged from the architecture. Every chat document has `tenantId`. Every query includes `tenantId` (D55, `docs/architecture.md`).

## 5. Queue and Runtime

- The admin system creates the tenant's FIFO queue on LocalStack in development (D57). The name is derived from `slug`. Creation is idempotent.
- Each main queue `harness-<slug>.fifo` has a dead-letter queue `harness-<slug>-dlq.fifo`, created with it (FIFO). The main queue's redrive policy sends a message to the dead-letter queue after 5 receives without deletion (D30). The harness derives the dead-letter URL from the main queue URL and does not store it in the tenant document.
- Until the admin system exists, a seed tenant document points `queueUrl` at a queue already created by the LocalStack init script (e.g. `harness-client-a.fifo`). The harness does not create queues.
- At startup the harness reads tenants with a `queueUrl` and runs one poller and one reply loop per tenant (D71). The Lambda publishes for every tenant, so the gateway (§6) decides per message.
- A tenant document that fails validation at startup is skipped and logged as `invalid-tenant`, with its ids and the fields at fault. The other tenants start. The skipped tenant is not served until its document is fixed and the harness restarts; its messages wait in its queue, up to the retention time of the queue. The harness does not start if no valid tenant is left.
- If a queue cannot be read, its poller waits 1 second and doubles the wait after each failure in a row, up to 1 minute. The other tenants are not affected.
- On SIGTERM or SIGINT the harness takes no new work and exits after finishing what is in progress. A reply can take about two minutes, so set the stop timeout of the host above that (Docker waits only 10 seconds by default). A process killed during a send leaves the reply `unconfirmed`, and it is not sent again (D46).
- Every message is processed in the context of its tenant. Rules for retries are in D25, D30, D45, and D46.

## 6. Blocked Messages

The Lambda publishes every message. The harness gateway runs first (D59):

- Tenant not `active`: discard. Acknowledge, store nothing, no reply.
- `billingStatus` not `active`, or quota exhausted: persist the message in MongoDB, no Haiku call, no reply, no compaction. Acknowledge. The next message from the chat with quota gets a reply to the whole thread (D60), without its oldest messages if it is too large (D61). The quota can be that of the tenant or that of the chat (D74).
- Invalid messages (not JSON, failed contract, or a `tenantId` that does not match the queue's tenant) are copied to the dead-letter queue and then deleted from the main queue. They are not retried (D29).
- A message that could not be stored (MongoDB error) is not acknowledged. SQS redelivers it. After 5 receives the redrive policy moves it to the dead-letter queue (D30).
- Errors while answering (MongoDB, Haiku, WhatsApp) are retried from the chat document, up to 5 attempts, and then logged (D30, D71). They never reach the dead-letter queue. The DLQ is not used for gateway outcomes.

## 7. Isolation

Tenant rules from the architecture still apply: every tenant-owned document carries `tenantId`, every query includes it, and tenant identity comes from the queue the message arrived on, never from message content alone.

## 8. Out of Scope for the Harness

Login, sessions, Auth0, users, memberships and roles, account creation, provisioning workflow, Stripe integration and webhooks, fiscal data, invitations, admin UI. These live in the Next.js admin system.
