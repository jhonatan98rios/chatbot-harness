import { ChatHistory, toChatMessage, type ChatMessage } from "../domain/chat-history.ts";
import type { InboundMessage } from "../domain/inbound-message.ts";
import type { ChatHistoryRepository } from "../repositories/chat-history-repository.ts";

/** Whole thread of one chat, as handed to inference. A snapshot: later messages do not change it. */
export interface ChatThread {
  readonly tenantId: string;
  readonly chatId: string;
  readonly messages: readonly ChatMessage[];
}

/** Port for inference and reply. Resolve only after the reply is sent; reject to keep the messages unanswered. */
export interface ThreadDispatcher {
  dispatch(thread: ChatThread): Promise<void>;
}

/** Deletes the SQS message that carried an inbound message. Called only after it is answered. */
export type Acknowledge = () => Promise<void>;

export type RecordOutcome = "stored" | "duplicate";

export interface ChatMessageServiceOptions {
  /** Quiet period per chat before its thread is dispatched. */
  readonly debounceMs: number;
  /** Unanswered messages per chat that force an immediate dispatch. */
  readonly maxUnanswered: number;
}

interface Unanswered {
  readonly messageId: string;
  readonly acks: Acknowledge[];
}

interface ChatState {
  readonly history: ChatHistory;
  /** Messages not yet answered, in arrival order. */
  readonly unanswered: Unanswered[];
  inFlight: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Stores inbound messages and dispatches each chat's thread after a quiet period.
 *
 * Each message is persisted first, then enters the chat's in-memory history,
 * then joins the unanswered list. The thread is dispatched when the debounce
 * timer fires or when the unanswered list reaches the limit. Only one dispatch
 * runs per chat at a time. Messages are acknowledged after their dispatch
 * succeeds. A redelivered message that is still unanswered waits for the same
 * answer; one already answered is acknowledged at once.
 *
 * Histories stay in memory; eviction is not implemented yet.
 */
export class ChatMessageService {
  private readonly chats = new Map<string, ChatState>();

  constructor(
    private readonly repository: ChatHistoryRepository,
    private readonly dispatcher: ThreadDispatcher,
    private readonly options: ChatMessageServiceOptions,
  ) {}

  async recordInbound(message: InboundMessage, acknowledge: Acknowledge): Promise<RecordOutcome> {
    const state = await this.stateFor(message.tenantId, message.chatId);
    if (state.history.hasMessage(message.messageId)) {
      await this.redelivery(state, message.messageId, acknowledge);
      return "duplicate";
    }
    await this.repository.appendMessage(message.tenantId, message.chatId, toChatMessage(message));
    state.history.appendInbound(message);
    state.unanswered.push({ messageId: message.messageId, acks: [acknowledge] });
    this.onArrival(state);
    return "stored";
  }

  /** Cancels pending timers without dispatching. Use on shutdown and in tests. */
  close(): void {
    for (const state of this.chats.values()) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
  }

  private async stateFor(tenantId: string, chatId: string): Promise<ChatState> {
    const key = chatKey(tenantId, chatId);
    const cached = this.chats.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const stored = await this.repository.findMessages(tenantId, chatId);
    const raced = this.chats.get(key);
    if (raced !== undefined) {
      return raced;
    }
    const state: ChatState = {
      history: ChatHistory.open(tenantId, chatId, stored),
      unanswered: [],
      inFlight: false,
      timer: undefined,
    };
    this.chats.set(key, state);
    return state;
  }

  private async redelivery(
    state: ChatState,
    messageId: string,
    acknowledge: Acknowledge,
  ): Promise<void> {
    const pending = state.unanswered.find((entry) => entry.messageId === messageId);
    if (pending !== undefined) {
      pending.acks.push(acknowledge);
      return;
    }
    await acknowledge();
  }

  private onArrival(state: ChatState): void {
    if (state.inFlight) {
      return; // the flush that ends the current dispatch re-checks the list
    }
    if (state.unanswered.length >= this.options.maxUnanswered) {
      void this.flush(state);
      return;
    }
    this.armTimer(state);
  }

  private armTimer(state: ChatState): void {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void this.flush(state);
    }, this.options.debounceMs);
  }

  private async flush(state: ChatState): Promise<void> {
    if (state.inFlight || state.unanswered.length === 0) {
      return;
    }
    clearTimeout(state.timer);
    state.timer = undefined;
    const batchSize = state.unanswered.length;
    state.inFlight = true;
    const delivered = await this.dispatcher
      .dispatch({
        tenantId: state.history.tenantId,
        chatId: state.history.chatId,
        messages: state.history.messages.slice(),
      })
      .then(
        () => true,
        () => false,
      );
    state.inFlight = false;
    if (!delivered) {
      // Messages stay unanswered; they are retried after another quiet period.
      this.armTimer(state);
      return;
    }
    await this.acknowledgeAnswered(state.unanswered.splice(0, batchSize));
    this.afterFlush(state);
  }

  /**
   * A failed delete is not retried here. SQS redelivers the message, and the
   * redelivery is then acknowledged as a duplicate of an answered message.
   */
  private async acknowledgeAnswered(answered: readonly Unanswered[]): Promise<void> {
    await Promise.allSettled(answered.flatMap((entry) => entry.acks.map((ack) => ack())));
  }

  private afterFlush(state: ChatState): void {
    if (state.unanswered.length >= this.options.maxUnanswered) {
      void this.flush(state);
    } else if (state.unanswered.length > 0) {
      this.armTimer(state);
    }
  }
}

function chatKey(tenantId: string, chatId: string): string {
  return JSON.stringify([tenantId, chatId]);
}
