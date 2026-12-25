import type { AssistantEntry, ChatEntry, Delivery, HumanEntry } from "../domain/chat-entry.ts";
import type {
  AppendOutcome,
  ChatHistoryRepository,
  ChatRef,
  ReplyRef,
} from "./chat-history-repository.ts";
import type { ClaimedChat, ReplyScheduleRepository } from "./reply-schedule-repository.ts";

/**
 * Fake business context of the mocked tenant (a coffee shop in Bento Gonçalves, RS).
 * All data is invented for testing: address, phone, prices and menu are not real.
 */
const MOCK_BUSINESS_CONTEXT = `
Business: Café Vinhedo Dourado (fictional), specialty coffee and bakery in Bento Gonçalves, RS, Brazil.
Address: Rua Exemplo das Parreiras, 1200, Centro, Bento Gonçalves - RS. Near the Praça Dante Alighieri.
WhatsApp/phone: (54) 99999-0000. Instagram: @cafevinhedodourado (fictional).

Opening hours:
- Monday: closed
- Tuesday to Friday: 07:30 to 19:00
- Saturday: 08:00 to 20:00
- Sunday: 08:00 to 14:00
- Public holidays: closed, unless announced on Instagram.

Payment: cash, Pix, debit and credit cards (Visa, Master, Elo), meal vouchers (Alelo, Sodexo). No checks.
Wi-Fi: yes, network "Dourado-Clientes". Pet friendly on the terrace. Accessible entrance. Parking: street only.
Delivery: via iFood and by WhatsApp within 4 km of the shop, R$ 8,00 fee, orders minimum R$ 30,00. Delivery hours same as opening hours.
Reservations: not accepted; tables are first come, first served. Groups of 8+ people: ask on WhatsApp.
Birthday cake: order at least 48 hours ahead, 1 kg minimum, flavours listed in the catalog.

Catalog (prices in BRL, fake):
Coffee:
- Espresso: R$ 7,00
- Double espresso: R$ 9,00
- Cappuccino (180 ml): R$ 14,00
- Latte (300 ml): R$ 15,50
- Flat white: R$ 16,00
- Coffee of the day (filter, 300 ml): R$ 9,50
- Cold brew (400 ml): R$ 17,00
- Affogato (espresso over vanilla ice cream): R$ 19,00
- Plant milk (oat or almond) available on any coffee: +R$ 3,00
Teas and drinks:
- Chai latte: R$ 15,00
- Hot chocolate with Serra Gaúcha milk: R$ 13,00
- Fresh orange juice (300 ml): R$ 12,00
- Natural lemonade with mint: R$ 10,00
- Sparkling water 350 ml: R$ 6,00
Bakery (fresh daily):
- Pão de queijo (unit): R$ 4,50
- Croissant (butter or chocolate): R$ 11,00
- Sourdough bread slice with butter and jam: R$ 12,00
- Cinnamon roll: R$ 13,50
- Carrot cake slice: R$ 14,00
- Brownie with walnuts: R$ 12,50
Savoury:
- Ham and cheese toast on sourdough: R$ 18,00
- Caprese sandwich with pesto: R$ 22,00
- Mushroom and polenta quiche (slice): R$ 19,50
- Salad bowl (seasonal vegetables, grilled chicken or chickpeas): R$ 26,00
Vegan and gluten-free: the carrot cake and the pão de queijo are NOT gluten-free. Gluten-free option: caprese sandwich without bread (salad with mozzarella and pesto, R$ 22,00). Vegan options: oat cappuccino, cold brew, lemonade, salad bowl with chickpeas.
Wine tasting Thursday 18:00 to 20:00, 3 wines from Serra Gaúcha with charcuterie board: R$ 85,00 per person, book on WhatsApp.

Policies: the shop does not sell wine by the bottle to take away. Allergen info: ask staff; nuts used in brownie and some cakes. Refunds: only if the order is wrong.`;

/** Time zone of the mocked business (Bento Gonçalves, RS). */
export const MOCK_TIME_ZONE = "America/Sao_Paulo";

/**
 * System prompt mocked for every tenant until the tenant store exists.
 * Replace with a read from the tenant document (docs/architecture.md, section 7).
 */
export const MOCK_SYSTEM_PROMPT = `
  You are a helpful assistant answering WhatsApp messages for a customer of the business below. Reply briefly, in the language of the customer. Use only the business information given; if something is not listed, say you do not know and suggest contacting the shop.
${MOCK_BUSINESS_CONTEXT}
`;

interface Schedule {
  readonly replyAt: number;
  readonly pendingSince: number;
  readonly attempts: number;
  readonly lockedUntil?: number;
}

interface InMemoryChat {
  readonly entries: ChatEntry[];
  schedule: Schedule | undefined;
}

/**
 * In-memory adapter of the chat and reply schedule ports. Nothing survives the process.
 * One map per tenant, so tenant isolation is structural. Stands in for MongoDB until it is built.
 */
export class InMemoryChatHistoryRepository
  implements ChatHistoryRepository, ReplyScheduleRepository
{
  private readonly byTenant = new Map<string, Map<string, InMemoryChat>>();

  findChat(tenantId: string, chatId: string): Promise<readonly ChatEntry[]> {
    return Promise.resolve(this.chatOf(tenantId, chatId).entries.slice());
  }

  replaceHead(
    { tenantId, chatId }: ChatRef,
    read: readonly ChatEntry[],
    entries: readonly ChatEntry[],
  ): Promise<boolean> {
    const current = this.chatOf(tenantId, chatId).entries;
    const [last, stored] = [read.at(-1), current[read.length - 1]];
    const same =
      last !== undefined &&
      last.role === stored?.role &&
      last.receivedAt === stored.receivedAt &&
      last.text === stored.text;
    if (!same) return Promise.resolve(false);
    current.splice(0, read.length, ...entries);
    return Promise.resolve(true);
  }

  appendHumanIfAbsent(
    tenantId: string,
    chatId: string,
    entry: HumanEntry,
    replyAt?: number,
  ): Promise<AppendOutcome> {
    const chat = this.chatOf(tenantId, chatId);
    const exists = chat.entries.some(
      (stored) => stored.role === "human" && stored.messageId === entry.messageId,
    );
    if (!exists && replyAt !== undefined) {
      const pendingSince = Math.min(chat.schedule?.pendingSince ?? Infinity, entry.receivedAt);
      chat.schedule = { attempts: 0, ...chat.schedule, replyAt, pendingSince };
    }
    return Promise.resolve(appendUnless(exists, chat.entries, entry));
  }

  appendReplyIfAbsent(
    tenantId: string,
    chatId: string,
    entry: AssistantEntry,
  ): Promise<AppendOutcome> {
    const { entries } = this.chatOf(tenantId, chatId);
    const exists = entries.some(
      (stored) =>
        stored.role === "assistant" && stored.answers.some((id) => entry.answers.includes(id)),
    );
    return Promise.resolve(appendUnless(exists, entries, entry));
  }

  moveDelivery(ref: ReplyRef, from: Delivery, to: Delivery): Promise<boolean> {
    const { entries } = this.chatOf(ref.tenantId, ref.chatId);
    const index = entries.findIndex(
      (stored) =>
        stored.role === "assistant" && stored.replyTo === ref.replyTo && stored.delivery === from,
    );
    const current = entries[index];
    if (current?.role !== "assistant") {
      return Promise.resolve(false);
    }
    entries[index] = { ...current, delivery: to };
    return Promise.resolve(true);
  }

  claimDue(tenantId: string, now: number, lockedUntil: number): Promise<ClaimedChat | undefined> {
    const due = [...(this.byTenant.get(tenantId) ?? [])]
      .flatMap(([chatId, { schedule }]) => (schedule === undefined ? [] : [{ chatId, schedule }]))
      .filter(({ schedule }) => schedule.replyAt <= now && (schedule.lockedUntil ?? 0) <= now)
      .toSorted((a, b) => a.schedule.replyAt - b.schedule.replyAt)[0];
    if (due === undefined) return Promise.resolve(undefined);
    const { chatId, schedule } = due;
    const claimed = { ...schedule, lockedUntil, attempts: schedule.attempts + 1 };
    this.chatOf(tenantId, chatId).schedule = claimed;
    return Promise.resolve({ tenantId, chatId, ...claimed });
  }

  complete(claim: ClaimedChat): Promise<void> {
    this.release(claim, ({ replyAt, pendingSince }) =>
      replyAt === claim.replyAt ? undefined : { replyAt, pendingSince, attempts: 0 },
    );
    return Promise.resolve();
  }

  retry(claim: ClaimedChat, replyAt: number): Promise<void> {
    this.release(claim, ({ pendingSince, attempts }) => ({ replyAt, pendingSince, attempts }));
    return Promise.resolve();
  }

  /** The mock returns the same prompt for every tenant; the tenant argument is not needed yet. */
  findSystemPrompt(): Promise<string> {
    return Promise.resolve(MOCK_SYSTEM_PROMPT);
  }

  findTimeZone(): Promise<string> {
    return Promise.resolve(MOCK_TIME_ZONE);
  }

  /** Applies `next` only while the claim still holds the lock. */
  private release(claim: ClaimedChat, next: (current: Schedule) => Schedule | undefined): void {
    const chat = this.chatOf(claim.tenantId, claim.chatId);
    if (chat.schedule?.lockedUntil === claim.lockedUntil) {
      chat.schedule = next(chat.schedule);
    }
  }

  private chatOf(tenantId: string, chatId: string): InMemoryChat {
    let chats = this.byTenant.get(tenantId);
    if (chats === undefined) {
      chats = new Map<string, InMemoryChat>();
      this.byTenant.set(tenantId, chats);
    }
    let chat = chats.get(chatId);
    if (chat === undefined) {
      chat = { entries: [], schedule: undefined };
      chats.set(chatId, chat);
    }
    return chat;
  }
}

function appendUnless(exists: boolean, entries: ChatEntry[], entry: ChatEntry): AppendOutcome {
  if (exists) {
    return "exists";
  }
  entries.push(entry);
  return "appended";
}
