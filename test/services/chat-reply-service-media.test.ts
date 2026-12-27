import { expect, it } from "bun:test";
import type { MediaType } from "../../src/domain/inbound-message.ts";
import type { HumanEntry } from "../../src/domain/chat-entry.ts";
import { MEDIA_NOTICE } from "../../src/services/chat-reply-service.ts";
import { DUE, human, ReplyWorld } from "../support/reply-world.ts";

/** Media received from the customer, without a caption unless given. */
function mediaOf(messageId: string, receivedAt: number, media: MediaType, text = ""): HumanEntry {
  return { ...human(messageId, receivedAt, text), media };
}

it("answers a burst of media once, with the notice, no model call and one reply charged", async () => {
  const world = new ReplyWorld();
  const burst = [mediaOf("m1", 1, "audio"), mediaOf("m2", 2, "sticker")];

  expect(await world.replyTo(burst, 1)).toBe("answered");

  expect(world.inference.requests).toHaveLength(0);
  expect(world.sender.sent.map((sent) => sent.text)).toEqual([MEDIA_NOTICE]);
  expect((await world.stored()).at(-1)).toMatchObject({ answers: ["m1", "m2"], delivery: "sent" });
  const used = { replies: 1, tokens: 0 };
  expect(world.usedToday()).toEqual([used, used]);
});

it("sends no notice without quota of replies", async () => {
  const world = new ReplyWorld({ limits: { replies: 0 } });

  expect(await world.replyTo([mediaOf("m1", 1, "video")], 1)).toBe("no-quota");

  expect(world.sender.sent).toHaveLength(0);
});

it("lets the model answer a caption, telling it there was an image", async () => {
  const world = new ReplyWorld();

  await world.replyTo([mediaOf("m1", 1, "image", "how much?")], 1);

  expect(world.inference.requests[0]?.messages.map((message) => message.text)).toEqual([
    "[The customer sent this type of media: image. You cannot open it.]\nhow much?",
  ]);
});

it("lets the model answer a question followed by more photos than one reply covers", async () => {
  const world = new ReplyWorld();
  const photos = Array.from({ length: 12 }, (_, i) => mediaOf(`p${String(i)}`, 2 + i, "image"));

  await world.replyTo([human("m1", 1), ...photos], 1);

  expect(world.inference.requests[0]?.messages[0]?.text).toBe("text m1");
});

it("sends the notice again for media that arrives after an answered question", async () => {
  const world = new ReplyWorld();
  await world.replyTo([human("m1", 1)], 1);
  await world.repository.appendHumanIfAbsent("t", "c", mediaOf("m2", 2, "audio"));

  await world.service.reply({ ...DUE, pendingSince: 2 });

  expect(world.inference.requests).toHaveLength(1);
  expect(world.sender.sent.at(-1)?.text).toBe(MEDIA_NOTICE);
});
