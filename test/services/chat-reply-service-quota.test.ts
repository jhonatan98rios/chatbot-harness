import { describe, expect, it } from "bun:test";
import { failureOf } from "../support/failure-of.ts";
import { FakeInference } from "../support/fake-inference.ts";
import { CHAT, human, NOW, ReplyWorld, TODAY } from "../support/reply-world.ts";

const message = human("m1", 1);

describe("quota of a reply (D58, D72)", () => {
  it.each([
    ["the tenant", { limitTokens: 0, chatLimitTokens: 1_000_000 }],
    ["the chat", { limitTokens: 1_000_000, chatLimitTokens: 0 }],
  ])("keeps the message and calls nothing when %s has no quota", async (_who, limits) => {
    const world = new ReplyWorld(limits);

    expect(await world.replyTo([message], 1)).toBe("no-quota");

    expect(world.inference.requests).toHaveLength(0);
    expect(world.sender.sent).toHaveLength(0);
    expect(await world.stored()).toEqual([message]);
  });

  it("records the actual tokens, for the tenant and the chat, on the tenant's day", async () => {
    const world = new ReplyWorld({ inference: new FakeInference("answer", 0, 40) });

    expect(await world.replyTo([message], 1)).toBe("answered");

    expect(await world.usage.consumed("t", TODAY)).toBe(40);
    expect(world.chatUsage.consumed(CHAT, TODAY)).toBe(40);
  });

  it("answers again the next day, with everything stored meanwhile (D60)", async () => {
    const world = new ReplyWorld({
      inference: new FakeInference("answer", 0, 5_000),
      limitTokens: 6_000,
    });
    await world.replyTo([message], 1);
    await world.repository.appendHumanIfAbsent("t", "c", human("m2", 2));
    expect(await world.service.reply({ ...CHAT, pendingSince: 2 })).toBe("no-quota");

    world.now = NOW + 24 * 3_600_000;
    await world.repository.appendHumanIfAbsent("t", "c", human("m3", 3));

    expect(await world.service.reply({ ...CHAT, pendingSince: 3 })).toBe("answered");
    expect(world.inference.requests.at(-1)?.messages.map((entry) => entry.text)).toEqual([
      "text m1",
      "answer",
      "text m2",
      "text m3",
    ]);
  });
});

describe("quota of a failed reply", () => {
  it("returns the reservation when the call fails (D62)", async () => {
    const world = new ReplyWorld({ inference: new FakeInference("answer", 1) });

    expect(await failureOf(world.replyTo([message], 1))).toEqual(new Error("inference failed"));

    expect(await world.usage.consumed("t", TODAY)).toBe(0);
    expect(world.chatUsage.consumed(CHAT, TODAY)).toBe(0);
  });

  it("charges a billed call that gave no text, and stores no reply (D73)", async () => {
    const world = new ReplyWorld({ inference: new FakeInference("", 0, 40) });

    const error = await failureOf(world.replyTo([message], 1));

    expect(error).toEqual(new Error("inference returned no text"));
    expect(await world.usage.consumed("t", TODAY)).toBe(40);
    expect(await world.stored()).toEqual([message]);
  });
});
