import type { InboundMessage } from "../domain/inbound-message.ts";

/** Deletes the SQS message. Called once it is stored, or discarded. */
export type Acknowledge = () => Promise<void>;

/**
 * Every outcome is acknowledged.
 * - `scheduled`: the message is stored and its chat has a reply scheduled (D71).
 * - `discarded`: tenant not active. Nothing stored (D59).
 * - `stored-no-billing`: billing not active. Message stored, no reply scheduled (D59).
 */
export type HandleOutcome = "scheduled" | "discarded" | "stored-no-billing";

/** Anything that takes in one inbound message. */
export interface InboundService {
  handle(message: InboundMessage, acknowledge: Acknowledge): Promise<HandleOutcome>;
}
