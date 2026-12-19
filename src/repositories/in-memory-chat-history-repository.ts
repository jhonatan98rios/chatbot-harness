import type { AssistantEntry, ChatEntry, Delivery, HumanEntry } from "../domain/chat-entry.ts";
import type { AppendOutcome, ChatHistoryRepository, ReplyRef } from "./chat-history-repository.ts";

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

/**
 * In-memory adapter of ChatHistoryRepository. Nothing survives the process.
 * One map per tenant, so tenant isolation is structural. Stands in for MongoDB until it is built.
 */
export class InMemoryChatHistoryRepository implements ChatHistoryRepository {
  private readonly byTenant = new Map<string, Map<string, ChatEntry[]>>();

  findChat(tenantId: string, chatId: string): Promise<readonly ChatEntry[]> {
    return Promise.resolve(this.entriesOf(tenantId, chatId).slice());
  }

  replaceChat(tenantId: string, chatId: string, entries: readonly ChatEntry[]): Promise<void> {
    const current = this.entriesOf(tenantId, chatId);
    current.splice(0, current.length, ...entries);
    return Promise.resolve();
  }

  appendHumanIfAbsent(tenantId: string, chatId: string, entry: HumanEntry): Promise<AppendOutcome> {
    const entries = this.entriesOf(tenantId, chatId);
    const exists = entries.some(
      (stored) => stored.role === "human" && stored.messageId === entry.messageId,
    );
    return Promise.resolve(appendUnless(exists, entries, entry));
  }

  appendReplyIfAbsent(
    tenantId: string,
    chatId: string,
    entry: AssistantEntry,
  ): Promise<AppendOutcome> {
    const entries = this.entriesOf(tenantId, chatId);
    const exists = entries.some(
      (stored) => stored.role === "assistant" && stored.replyTo === entry.replyTo,
    );
    return Promise.resolve(appendUnless(exists, entries, entry));
  }

  moveDelivery(ref: ReplyRef, from: Delivery, to: Delivery): Promise<boolean> {
    const entries = this.entriesOf(ref.tenantId, ref.chatId);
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

  /** The mock returns the same prompt for every tenant; the tenant argument is not needed yet. */
  findSystemPrompt(): Promise<string> {
    return Promise.resolve(MOCK_SYSTEM_PROMPT);
  }

  findTimeZone(): Promise<string> {
    return Promise.resolve(MOCK_TIME_ZONE);
  }

  private entriesOf(tenantId: string, chatId: string): ChatEntry[] {
    let chats = this.byTenant.get(tenantId);
    if (chats === undefined) {
      chats = new Map<string, ChatEntry[]>();
      this.byTenant.set(tenantId, chats);
    }
    let entries = chats.get(chatId);
    if (entries === undefined) {
      entries = [];
      chats.set(chatId, entries);
    }
    return entries;
  }
}

function appendUnless(exists: boolean, entries: ChatEntry[], entry: ChatEntry): AppendOutcome {
  if (exists) {
    return "exists";
  }
  entries.push(entry);
  return "appended";
}
