import { type Collection, MongoServerError } from "mongodb";
import { z } from "zod";
import type { AssistantEntry, ChatEntry, Delivery, HumanEntry } from "../domain/chat-entry.ts";
import type { AppendOutcome, ChatHistoryRepository, ReplyRef } from "./chat-history-repository.ts";
import { MOCK_SYSTEM_PROMPT, MOCK_TIME_ZONE } from "./in-memory-chat-history-repository.ts";

const DUPLICATE_KEY_ERROR = 11000;

/** Edge validation of stored entries (docs/quality.md, Q3). */
const deliverySchema = z.enum(["pending", "sending", "sent", "unconfirmed", "rejected"]);
const entrySchema = z.discriminatedUnion("role", [
  z.object({
    role: z.literal("summary"),
    text: z.string(),
    receivedAt: z.number(),
  }),
  z.object({
    role: z.literal("human"),
    messageId: z.string(),
    text: z.string(),
    receivedAt: z.number(),
  }),
  z.object({
    role: z.literal("assistant"),
    replyTo: z.string(),
    text: z.string(),
    receivedAt: z.number(),
    delivery: deliverySchema,
  }),
]);
const entriesSchema = z.array(entrySchema);

/** Shape of the chat document (D33). Entries are validated on read. */
interface StoredChat {
  readonly tenantId: string;
  readonly chatId: string;
  readonly entries: ChatEntry[];
}

/**
 * MongoDB adapter of ChatHistoryRepository (D13, D33, D42, D46).
 *
 * One document per chat: `{ tenantId, chatId, entries: [...] }`, with a unique index on
 * `{ tenantId, chatId }`. Every write is a single-document conditional update, so the
 * dedupe and the delivery transitions are atomic on the server. No lock, no read-then-write.
 *
 * Tenant system prompt and time zone are still the mock constants (D9 is not stored yet).
 */
export class MongoChatHistoryRepository implements ChatHistoryRepository {
  constructor(private readonly chats: Collection<StoredChat>) {}

  /** Creates the unique index that makes the upsert-based appends safe. Call once at startup. */
  async ensureIndexes(): Promise<void> {
    await this.chats.createIndex({ tenantId: 1, chatId: 1 }, { unique: true }, undefined);
  }

  async findChat(tenantId: string, chatId: string): Promise<readonly ChatEntry[]> {
    const doc = await this.chats.findOne(
      { tenantId, chatId },
      { projection: { _id: 0, entries: 1 } },
    );
    return doc === null ? [] : entriesSchema.parse(doc.entries);
  }

  async replaceChat(
    tenantId: string,
    chatId: string,
    entries: readonly ChatEntry[],
  ): Promise<void> {
    await this.chats.updateOne(
      { tenantId, chatId },
      { $set: { entries: [...entries] } },
      { upsert: true },
    );
  }

  appendHumanIfAbsent(tenantId: string, chatId: string, entry: HumanEntry): Promise<AppendOutcome> {
    return this.appendIfAbsent(
      tenantId,
      chatId,
      { role: "human", messageId: entry.messageId },
      entry,
    );
  }

  appendReplyIfAbsent(
    tenantId: string,
    chatId: string,
    entry: AssistantEntry,
  ): Promise<AppendOutcome> {
    return this.appendIfAbsent(
      tenantId,
      chatId,
      { role: "assistant", replyTo: entry.replyTo },
      entry,
    );
  }

  async moveDelivery(ref: ReplyRef, from: Delivery, to: Delivery): Promise<boolean> {
    const result = await this.chats.updateOne(
      {
        tenantId: ref.tenantId,
        chatId: ref.chatId,
        entries: {
          $elemMatch: { role: "assistant", replyTo: ref.replyTo, delivery: from },
        },
      },
      { $set: { "entries.$[entry].delivery": to } },
      {
        arrayFilters: [
          { "entry.role": "assistant", "entry.replyTo": ref.replyTo, "entry.delivery": from },
        ],
      },
    );
    return result.matchedCount === 1;
  }

  /** The mock returns the same prompt for every tenant; the tenant argument is not needed yet. */
  findSystemPrompt(): Promise<string> {
    return Promise.resolve(MOCK_SYSTEM_PROMPT);
  }

  findTimeZone(): Promise<string> {
    return Promise.resolve(MOCK_TIME_ZONE);
  }

  /**
   * Pushes `entry` unless the chat already has an entry matching `duplicate`.
   * When the filter does not match, the upsert tries to insert a second document with the
   * same `{ tenantId, chatId }` and the unique index rejects it with E11000: that means "exists".
   * A first append of a brand-new chat can also hit E11000 when two copies race to create the
   * document; one retry then matches the now-existing document, so it is not mistaken for a duplicate.
   */
  private async appendIfAbsent(
    tenantId: string,
    chatId: string,
    duplicate: Record<string, string>,
    entry: ChatEntry,
  ): Promise<AppendOutcome> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.chats.updateOne(
          { tenantId, chatId, entries: { $not: { $elemMatch: duplicate } } },
          { $push: { entries: entry } },
          { upsert: true },
        );
        return "appended";
      } catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== DUPLICATE_KEY_ERROR) {
          throw error;
        }
      }
    }
    return "exists";
  }
}
