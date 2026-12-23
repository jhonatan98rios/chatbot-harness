import type { InboundMessage } from "../domain/inbound-message.ts";

/** Deletes the SQS message that carried an inbound message. Called only once it is answered. */
export type Acknowledge = () => Promise<void>;

/**
 * - `answered`: the reply was sent now and the SQS message was acknowledged.
 * - `already-answered`: a previous delivery was final; the SQS message was acknowledged.
 * - `unconfirmed`: a previous send had an unknown outcome; it is marked and not sent again.
 * - `in-progress`: another copy is being stored right now. Not acknowledged here.
 * - `discarded`: tenant not active. Acknowledged, nothing stored (gateway, D59).
 * - `stored`: billing not active. Human message stored, no reply, acknowledged (gateway, D59).
 */
export type HandleOutcome =
  "answered" | "already-answered" | "unconfirmed" | "in-progress" | "discarded" | "stored";

/** Anything that handles one inbound message: the gateway and the message service behind it. */
export interface InboundService {
  handle(message: InboundMessage, acknowledge: Acknowledge): Promise<HandleOutcome>;
}
