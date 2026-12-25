import { type Collection, type Filter, MongoServerError, type UpdateFilter } from "mongodb";
import { z } from "zod";
import type { AssistantEntry, ChatEntry, Delivery, HumanEntry } from "../domain/chat-entry.ts";
import type {
  AppendOutcome,
  ChatHistoryRepository,
  ChatRef,
  ReplyRef,
} from "./chat-history-repository.ts";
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
    /** Absent in replies stored before D71, which answered only `replyTo`. */
    answers: z.array(z.string()).optional(),
    text: z.string(),
    receivedAt: z.number(),
    delivery: deliverySchema,
  }),
]);
const entriesSchema = z.array(
  entrySchema.transform((entry): ChatEntry =>
    entry.role === "assistant" ? { ...entry, answers: entry.answers ?? [entry.replyTo] } : entry,
  ),
);

/** Shape of the chat document (D33, D71, D72). Validated on read. */
export interface StoredChat {
  readonly tenantId: string;
  readonly chatId: string;
  readonly entries: ChatEntry[];
  /** When the pending messages are answered. Absent when nothing is scheduled. */
  readonly replyAt?: number;
  /** Time of the first message of the scheduled burst. Written and removed with `replyAt`. */
  readonly pendingSince?: number;
  /** Set while a worker answers the chat. */
  readonly lockedUntil?: number;
  /** Claims since the last finished reply. */
  readonly attempts?: number;
  /** Quota tokens the chat used in its latest period. Absent until its first reply. */
  readonly usage?: { readonly period: string; readonly consumed: number };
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

  async replaceHead(
    { tenantId, chatId }: ChatRef,
    read: readonly ChatEntry[],
    entries: readonly ChatEntry[],
  ): Promise<boolean> {
    const last = read.at(-1);
    if (last === undefined) return false;
    // Entries are only appended at the end, so if the last one read is still in its place, so are
    // the ones before it. After a replacement by another worker, it is not.
    const place = `entries.${String(read.length - 1)}`;
    const appended = { $slice: ["$entries", read.length, { $size: "$entries" }] };
    const result = await this.chats.updateOne(
      {
        tenantId,
        chatId,
        [`${place}.role`]: last.role,
        [`${place}.receivedAt`]: last.receivedAt,
        [`${place}.text`]: last.text,
      },
      // `$literal`: a message can start with "$", which would be read as a field path.
      [{ $set: { entries: { $concatArrays: [{ $literal: entries }, appended] } } }],
    );
    return result.matchedCount === 1;
  }

  appendHumanIfAbsent(
    tenantId: string,
    chatId: string,
    entry: HumanEntry,
    replyAt?: number,
  ): Promise<AppendOutcome> {
    const schedule =
      replyAt === undefined ? {} : { $set: { replyAt }, $min: { pendingSince: entry.receivedAt } };
    return this.appendIfAbsent(
      { tenantId, chatId },
      { role: "human", messageId: entry.messageId },
      { $push: { entries: entry }, ...schedule },
    );
  }

  appendReplyIfAbsent(
    tenantId: string,
    chatId: string,
    entry: AssistantEntry,
  ): Promise<AppendOutcome> {
    const answers = { $in: [...entry.answers] };
    return this.appendIfAbsent(
      { tenantId, chatId },
      { role: "assistant", $or: [{ answers }, { replyTo: answers }] },
      { $push: { entries: entry } },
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
   * Applies `update`, which pushes one entry, unless the chat already has an entry matching `duplicate`.
   * When the filter does not match, the upsert tries to insert a second document with the
   * same `{ tenantId, chatId }` and the unique index rejects it with E11000: that means "exists".
   * A first append of a brand-new chat can also hit E11000 when two copies race to create the
   * document; one retry then matches the now-existing document, so it is not mistaken for a duplicate.
   */
  private async appendIfAbsent(
    chat: Pick<StoredChat, "tenantId" | "chatId">,
    duplicate: Filter<ChatEntry>,
    update: UpdateFilter<StoredChat>,
  ): Promise<AppendOutcome> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.chats.updateOne(
          { ...chat, entries: { $not: { $elemMatch: duplicate } } },
          update,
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
