import { describe, expect, it } from "bun:test";
import { DEBOUNCE_MS, HarnessWorld, tenantOf } from "./support/harness-world.ts";

const A = "tenant-a";
const C = "chat-1";

describe("tenant isolation", () => {
  it("keeps the same chatId separate between tenants", async () => {
    const world = new HarnessWorld([tenantOf(A), tenantOf("tenant-b")]);
    const harness = world.harness();
    await world.receive(harness, A, C, "m1");
    world.now += DEBOUNCE_MS;

    expect(await harness.replier.replyNext("tenant-b")).toBe(false);
    expect(await harness.replier.replyNext(A)).toBe(true);

    expect(await world.repository.findChat("tenant-b", C)).toEqual([]);
    expect(world.sender.sent.map((reply) => reply.tenantId)).toEqual([A]);
  });

  it("stops a chat at its share of the quota, and still answers the others (D72)", async () => {
    const world = new HarnessWorld([tenantOf(A)]);
    // One reply is about 1,800 tokens reserved and 100 used, so a chat gets a few replies.
    const harness = world.harness(1_000_000, 2_200);
    const answeredChats = async (chatId: string, ids: string[]) => {
      for (const id of ids) {
        await world.receive(harness, A, chatId, `${chatId}-${id}`);
        world.now += DEBOUNCE_MS;
        await harness.replier.replyNext(A);
      }
      return world.sender.sent.filter((reply) => reply.chatId === chatId).length;
    };
    const flood = Array.from({ length: 20 }, (_, index) => `m${String(index)}`);

    const sent = await answeredChats("flood", flood);

    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThan(flood.length);
    expect(await answeredChats("normal", ["m1"])).toBe(1);
    world.now += 24 * 3_600_000;
    expect(await answeredChats("flood", ["next-day"])).toBe(sent + 1);
  });
});

describe("gateway end-to-end", () => {
  it("discards messages from an inactive tenant", async () => {
    const world = new HarnessWorld([tenantOf(A, { status: "suspended" })]);

    expect(await world.receive(world.harness(), A, C, "m1")).toBe("discarded");

    expect(await world.repository.findChat(A, C)).toEqual([]);
  });

  it("stores only, without reply, when billing is not active", async () => {
    const world = new HarnessWorld([tenantOf(A, { billingStatus: "past_due" })]);
    const harness = world.harness();

    expect(await world.receive(harness, A, C, "m1")).toBe("stored-no-billing");
    world.now += DEBOUNCE_MS;

    expect(await harness.replier.replyNext(A)).toBe(false);
    expect(await world.repository.findChat(A, C)).toEqual([
      { role: "human", messageId: "m1", text: "hi m1", receivedAt: 1_700_000_000_000 },
    ]);
  });

  it("does not answer when billing stops between the message and its reply (D58)", async () => {
    const world = new HarnessWorld([tenantOf(A)]);
    await world.receive(world.harness(), A, C, "m1");
    world.tenants[0] = tenantOf(A, { billingStatus: "past_due" });
    world.now += DEBOUNCE_MS;
    const harness = world.harness();

    expect(await harness.replier.replyNext(A)).toBe(true);
    expect(await harness.replier.replyNext(A)).toBe(false);
    expect(world.inference.requests).toEqual([]);
    expect(await world.repository.findChat(A, C)).toHaveLength(1);
  });

  it("answers with the whole backlog once quota returns (D60)", async () => {
    const world = new HarnessWorld([tenantOf(A)]);
    const blocked = world.harness(0);
    for (const id of ["m1", "m2"]) {
      await world.receive(blocked, A, C, id);
      world.now += DEBOUNCE_MS;
      await blocked.replier.replyNext(A);
    }
    expect(await blocked.replier.replyNext(A)).toBe(false);
    expect(world.inference.requests).toEqual([]);

    const harness = world.harness();
    await world.receive(harness, A, C, "m3");
    world.now += DEBOUNCE_MS;
    await harness.replier.replyNext(A);

    expect(world.inference.requests[0]?.messages.map((message) => message.text)).toEqual([
      "hi m1",
      "hi m2",
      "hi m3",
    ]);
    expect(world.sender.sent.map((reply) => reply.replyTo)).toEqual(["m3"]);
  });
});
