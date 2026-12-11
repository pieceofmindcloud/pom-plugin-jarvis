/**
 * Between the settings screen and the overlay, which may be in different
 * documents (a dock window is an iframe of the panel): the settings changed,
 * an enrollment needs the microphone, and the assistant's phase for the
 * screen to show. Same origin only, through a `BroadcastChannel`.
 */
export type Phase = "off" | "idle" | "listening" | "thinking" | "speaking" | "error";

export type ChannelMessage =
  | { type: "config-changed" }
  | { type: "enrolling"; active: boolean }
  | { type: "phase"; phase: Phase; detail?: string }
  /** The voice's level, 0..1, while it listens or speaks (for the home screen's orb). */
  | { type: "level"; value: number }
  | { type: "phase?" }
  | { type: "say"; text: string }
  /** Start listening now, without the wake word (a click on the orb); the leading tab acts. */
  | { type: "listen" };

const NAME = "pom-jarvis";

export function openChannel(onMessage: (message: ChannelMessage) => void): { post: (message: ChannelMessage) => void; close: () => void } {
  if (typeof BroadcastChannel === "undefined") return { post: () => {}, close: () => {} };
  const channel = new BroadcastChannel(NAME);
  channel.onmessage = (event: MessageEvent) => onMessage(event.data as ChannelMessage);
  return { post: (message) => channel.postMessage(message), close: () => channel.close() };
}
