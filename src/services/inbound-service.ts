import type { InboundMessage } from "../domain/inbound-message.ts";

/** Deletes the SQS message. Called once it is answered, stored without a reply, or discarded. */
export type Acknowledge = () => Promise<void>;

/**
 * - `answered`: the reply was sent now and the SQS message was acknowledged.
 * - `already-answered`: a previous delivery was final; the SQS message was acknowledged.
 * - `unconfirmed`: a previous send had an unknown outcome; it is marked and not sent again.
 * - `in-progress`: another copy is being stored right now. Not acknowledged here.
 * - `discarded`: tenant not active. Acknowledged, nothing stored (gateway, D59).
 * - `stored-no-billing`: billing not active. Message stored, no reply, acknowledged (gateway, D59).
 * - `stored-no-quota`: quota exhausted. Message stored, no reply, acknowledged (D59, D60).
 */
export type HandleOutcome =
  | "answered"
  | "already-answered"
  | "unconfirmed"
  | "in-progress"
  | "discarded"
  | "stored-no-billing"
  | "stored-no-quota";

/** Anything that handles one inbound message: the gateway and the message service behind it. */
export interface InboundService {
  handle(message: InboundMessage, acknowledge: Acknowledge): Promise<HandleOutcome>;
}
