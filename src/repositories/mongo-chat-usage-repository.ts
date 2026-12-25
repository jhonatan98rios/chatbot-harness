import type { Collection } from "mongodb";
import type { ChatRef } from "./chat-history-repository.ts";
import type { ChatUsageRepository } from "./chat-usage-repository.ts";
import type { StoredChat } from "./mongo-chat-history-repository.ts";

/**
 * MongoDB adapter of ChatUsageRepository (D72), over the same documents as the chats:
 * `usage: { period, consumed }`. Every call is one single-document conditional update.
 */
export class MongoChatUsageRepository implements ChatUsageRepository {
  constructor(private readonly chats: Collection<StoredChat>) {}

  async reserve(
    { tenantId, chatId }: ChatRef,
    period: string,
    tokens: number,
    limit: number,
  ): Promise<boolean> {
    if (tokens > limit) return false;
    const result = await this.chats.updateOne(
      {
        tenantId,
        chatId,
        // `$ne` also matches a chat that has no counter yet.
        $or: [{ "usage.period": { $ne: period } }, { "usage.consumed": { $lte: limit - tokens } }],
      },
      [
        {
          $set: {
            usage: {
              period: { $literal: period },
              consumed: {
                $cond: [
                  { $eq: ["$usage.period", { $literal: period }] },
                  { $add: ["$usage.consumed", tokens] },
                  tokens,
                ],
              },
            },
          },
        },
      ],
    );
    return result.matchedCount === 1;
  }

  async adjust({ tenantId, chatId }: ChatRef, period: string, delta: number): Promise<void> {
    await this.chats.updateOne(
      { tenantId, chatId, "usage.period": period },
      { $inc: { "usage.consumed": delta } },
    );
  }
}
