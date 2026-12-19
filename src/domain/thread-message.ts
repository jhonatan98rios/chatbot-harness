/** One entry of the thread handed to inference, in the order it is sent. */
export interface ThreadMessage {
  readonly role: "human" | "assistant";
  readonly text: string;
}
