import { describe, expect, it } from "bun:test";
import { FakeInference } from "../support/fake-inference.ts";
import { DEBOUNCE_MS, HarnessWorld, RETRY_POLICY, tenantOf } from "../support/harness-world.ts";

const T = "tenant-a";
const C = "chat-1";

/** A world with one message due, whose first `failures` inference calls fail. */
async function dueWorld(failures = 0) {
  const world = new HarnessWorld([tenantOf(T)], new FakeInference("answer", failures));
  const harness = world.harness();
  await world.receive(harness, T, C, "m1");
  world.now += DEBOUNCE_MS;
  return { world, harness, replier: harness.replier };
}

describe("DueChatReplier failures", () => {
  it("retries a failed reply after the wait, and reports the failure", async () => {
    const { world, replier } = await dueWorld(1);

    expect(await replier.replyNext(T)).toBe(true);
    expect(world.failures).toEqual([
      {
        tenantId: T,
        chatId: C,
        attempts: 1,
        gaveUp: false,
        error: new Error("inference failed"),
      },
    ]);
    world.now += RETRY_POLICY.retryMs - 1;
    expect(await replier.replyNext(T)).toBe(false);
    world.now += 1;
    expect(await replier.replyNext(T)).toBe(true);
    expect(world.sender.sent).toHaveLength(1);
  });

  it("gives up after 5 failures, and answers everything after the next message (D30)", async () => {
    const { world, harness, replier } = await dueWorld(RETRY_POLICY.maxAttempts);
    for (let attempt = 0; attempt < RETRY_POLICY.maxAttempts; attempt++) {
      expect(await replier.replyNext(T)).toBe(true);
      world.now += RETRY_POLICY.retryMs;
    }
    expect(world.failures.map((failure) => failure.gaveUp)).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(await replier.replyNext(T)).toBe(false);

    await world.receive(harness, T, C, "m2");
    world.now += DEBOUNCE_MS;
    await replier.replyNext(T);
    expect(world.sender.sent.map((reply) => reply.replyTo)).toEqual(["m2"]);
  });
});

describe("DueChatReplier claims", () => {
  it("takes over a chat whose worker died, once the claim expires", async () => {
    const { world, replier } = await dueWorld();
    await world.repository.claimDue(T, world.now, world.now + RETRY_POLICY.lockMs);

    expect(await replier.replyNext(T)).toBe(false);
    world.now += RETRY_POLICY.lockMs;
    expect(await replier.replyNext(T)).toBe(true);
    expect(world.sender.sent).toHaveLength(1);
  });

  it("gives up without a model call when every earlier worker died", async () => {
    const { world, replier } = await dueWorld();
    for (let attempt = 0; attempt < RETRY_POLICY.maxAttempts; attempt++) {
      await world.repository.claimDue(T, world.now, world.now + 1);
      world.now += 1;
    }

    expect(await replier.replyNext(T)).toBe(true);
    expect(world.failures.map((failure) => failure.gaveUp)).toEqual([true]);
    expect(world.inference.requests).toHaveLength(0);
    expect(await replier.replyNext(T)).toBe(false);
  });

  it("checks the chat again later when another worker is still sending", async () => {
    const { world, replier } = await dueWorld();
    const original = world.repository.moveDelivery.bind(world.repository);
    world.repository.moveDelivery = () => Promise.resolve(false);
    expect(await replier.replyNext(T)).toBe(true);
    expect(world.sender.sent).toHaveLength(0);

    world.repository.moveDelivery = original;
    world.now += RETRY_POLICY.retryMs;
    await replier.replyNext(T);
    expect(world.sender.sent).toHaveLength(1);
    expect(world.inference.requests).toHaveLength(1);
  });
});

describe("DueChatReplier system prompt (D9)", () => {
  it("uses the prompt of each tenant, as it is when the reply is given", async () => {
    const world = new HarnessWorld([
      tenantOf(T, { systemPrompt: "Padaria" }),
      tenantOf("tenant-b", { systemPrompt: "Oficina" }),
    ]);
    const harness = world.harness();
    const answer = async (tenantId: string, id: string) => {
      await world.receive(harness, tenantId, C, id);
      world.now += DEBOUNCE_MS;
      await harness.replier.replyNext(tenantId);
      return world.inference.requests.at(-1)?.systemPrompt;
    };

    expect(await answer(T, "m1")).toBe("Padaria");
    expect(await answer("tenant-b", "m1")).toBe("Oficina");
    world.tenants[0] = tenantOf(T, { systemPrompt: "Padaria, fechada hoje" });
    expect(await answer(T, "m2")).toBe("Padaria, fechada hoje");
  });

  it("does not call the model for a tenant with a blank prompt, and reports it", async () => {
    const { world, replier } = await dueWorld();
    world.tenants[0] = tenantOf(T, { systemPrompt: " \n" });

    expect(await replier.replyNext(T)).toBe(true);

    expect(world.inference.requests).toHaveLength(0);
    expect(world.failures[0]?.error).toEqual(new Error("tenant has no system prompt"));
    world.tenants[0] = tenantOf(T);
    world.now += RETRY_POLICY.retryMs;
    await replier.replyNext(T);
    expect(world.sender.sent).toHaveLength(1);
  });
});
