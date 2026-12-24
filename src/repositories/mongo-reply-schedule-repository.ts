import type { Collection } from "mongodb";
import { z } from "zod";
import type { StoredChat } from "./mongo-chat-history-repository.ts";
import type { ClaimedChat, ReplyScheduleRepository } from "./reply-schedule-repository.ts";

const claimSchema = z.object({
  tenantId: z.string(),
  chatId: z.string(),
  replyAt: z.number(),
  pendingSince: z.number(),
  attempts: z.number(),
  lockedUntil: z.number(),
});

/** MongoDB adapter of ReplyScheduleRepository, over the `chats` collection (D71). */
export class MongoReplyScheduleRepository implements ReplyScheduleRepository {
  constructor(private readonly chats: Collection<StoredChat>) {}

  /** Indexes only the chats with a reply scheduled. Call once at startup. */
  async ensureIndexes(): Promise<void> {
    await this.chats.createIndex(
      { tenantId: 1, replyAt: 1 },
      { partialFilterExpression: { replyAt: { $exists: true } } },
      undefined,
    );
  }

  async claimDue(
    tenantId: string,
    now: number,
    lockedUntil: number,
  ): Promise<ClaimedChat | undefined> {
    const chat = await this.chats.findOneAndUpdate(
      // `$not` also matches a chat with no `lockedUntil`.
      { tenantId, replyAt: { $lte: now }, lockedUntil: { $not: { $gt: now } } },
      { $set: { lockedUntil }, $inc: { attempts: 1 } },
      { sort: { replyAt: 1 }, returnDocument: "after", projection: { _id: 0, entries: 0 } },
    );
    return chat === null ? undefined : claimSchema.parse(chat);
  }

  async complete(claim: ClaimedChat): Promise<void> {
    const keepIfNewer = (field: string): object => ({
      $cond: [{ $eq: ["$replyAt", claim.replyAt] }, "$$REMOVE", field],
    });
    // One pipeline stage, so both conditions read `replyAt` as it was before the update.
    await this.chats.updateOne(heldBy(claim), [
      {
        $set: {
          replyAt: keepIfNewer("$replyAt"),
          pendingSince: keepIfNewer("$pendingSince"),
          lockedUntil: "$$REMOVE",
          attempts: "$$REMOVE",
        },
      },
    ]);
  }

  async retry(claim: ClaimedChat, replyAt: number): Promise<void> {
    await this.chats.updateOne(heldBy(claim), { $set: { replyAt }, $unset: { lockedUntil: "" } });
  }
}

function heldBy({
  tenantId,
  chatId,
  lockedUntil,
}: ClaimedChat): Pick<ClaimedChat, "tenantId" | "chatId" | "lockedUntil"> {
  return { tenantId, chatId, lockedUntil };
}
