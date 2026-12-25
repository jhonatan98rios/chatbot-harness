import { describe, expect, it } from "bun:test";
import { failureOf } from "../support/failure-of.ts";
import { FakeInference } from "../support/fake-inference.ts";
import { CHAT, human, NOW, ReplyWorld } from "../support/reply-world.ts";

const message = human("m1", 1);

describe("quota of a reply (D58, D74)", () => {
  it.each([
    ["replies of the tenant", { limits: { replies: 0 } }],
    ["tokens of the tenant", { limits: { tokens: 0 } }],
    ["replies of the chat", { chatLimits: { replies: 0 } }],
    ["tokens of the chat", { chatLimits: { tokens: 0 } }],
  ])("keeps the message and calls nothing without %s", async (_what, options) => {
    const world = new ReplyWorld(options);

    expect(await world.replyTo([message], 1)).toBe("no-quota");

    expect(world.inference.requests).toHaveLength(0);
    expect(world.sender.sent).toHaveLength(0);
    expect(await world.stored()).toEqual([message]);
  });

  it("counts the reply and its actual tokens, for the tenant and the chat, on its day", async () => {
    const world = new ReplyWorld({ inference: new FakeInference("answer", 0, 40) });

    expect(await world.replyTo([message], 1)).toBe("answered");

    const used = { replies: 1, tokens: 40 };
    expect(world.usedToday()).toEqual([used, used]);
  });

  it("answers again in the next period, with everything stored meanwhile (D60)", async () => {
    const world = new ReplyWorld({
      limits: { replies: 1 },
    });
    await world.replyTo([message], 1);
    await world.repository.appendHumanIfAbsent("t", "c", human("m2", 2));
    expect(await world.service.reply({ ...CHAT, pendingSince: 2 })).toBe("no-quota");

    world.now = NOW + 31 * 24 * 3_600_000;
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

    const nothing = { replies: 0, tokens: 0 };
    expect(world.usedToday()).toEqual([nothing, nothing]);
  });

  it("charges a billed call that gave no text, and stores no reply (D73)", async () => {
    const world = new ReplyWorld({ inference: new FakeInference("", 0, 40) });

    const error = await failureOf(world.replyTo([message], 1));

    expect(error).toEqual(new Error("inference returned no text"));
    expect(world.usedToday()[0]).toEqual({ replies: 0, tokens: 40 });
    expect(await world.stored()).toEqual([message]);
  });
});
