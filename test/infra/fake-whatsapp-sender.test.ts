import { expect, it } from "bun:test";
import { FakeWhatsappSender } from "../../src/infra/fake-whatsapp-sender.ts";
import type { LogSink } from "../../src/infra/file-log.ts";

it("writes the reply to the log sink instead of sending it", async () => {
  const lines: Record<string, unknown>[] = [];
  const log: LogSink = {
    write: (entry) => {
      lines.push(entry);
      return Promise.resolve();
    },
  };

  await new FakeWhatsappSender(log).send({
    tenantId: "tenant-a",
    chatId: "chat-1",
    replyTo: "msg-1",
    text: "answer",
  });

  expect(lines).toEqual([
    {
      event: "whatsapp.send",
      tenantId: "tenant-a",
      chatId: "chat-1",
      replyTo: "msg-1",
      text: "answer",
    },
  ]);
});
