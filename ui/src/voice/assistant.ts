/**
 * The assistant, without React: it listens for the wake word (`listener.ts`),
 * hands the command to its target, and speaks the outcome. Its phase drives
 * the overlay:
 *
 * - `idle`: waiting for the wake word (nothing drawn but a small mark);
 * - `listening`: the wake word was heard, the command is being recorded;
 * - `thinking`: the command is transcribed and on its way (Chat or plugin);
 * - `speaking`: the reply is being spoken;
 * - `error`: something failed, said for a moment, then `idle` again.
 *
 * While thinking or speaking the listener is paused, so the assistant never
 * hears itself. `cancel` (Esc, a click) stops whatever is under way.
 */
import { VoiceListener, type Command, type VoiceSettings, type VoiceState } from "./listener";
import type { Microphone } from "./audio";
import type { Phase } from "./channel";
import type { Speech } from "./speak";
import type { ChatAnswer, Transcript } from "../host/runtime";

export type Target = {
  kind: "chat" | "harness" | "plugin" | "tool";
  code: string;
  tool: string;
  argument: string;
  agent: string;
  chat_model: string;
};

export type Config = VoiceSettings & {
  enabled: boolean;
  speak: boolean;
  voice: string;
  rate: number;
  target: Target;
};

/** The outcome of a delivery to a plugin (`rpc.delivery`). */
export type Delivered = { state: "sent" | "error" | "sending" | "unknown"; result?: string; error?: string };

export type AssistantDeps = {
  transcribe: (file: Blob, model: string, language: string) => Promise<Transcript>;
  ask: (text: string, options: { model?: string; signal?: AbortSignal }) => Promise<ChatAnswer>;
  /** Sends the command to a plugin and resolves with how it went. */
  deliver: (command: Command, signal: AbortSignal) => Promise<Delivered>;
  speak: (text: string, onLevel: (level: number) => void) => Speech;
  /** Phase, a line about it and the text to show (the command, the reply). */
  onPhase: (phase: Phase, detail: string, text: string) => void;
  onLevel: (level: number) => void;
  t: (key: string, values?: Record<string, unknown>) => string;
  openMic?: () => Promise<Microphone>;
};

/** How long an error stays on screen before the assistant waits again. */
export const ERROR_MS = 4000;
/** How long the reply stays on screen after it was spoken. */
export const LINGER_MS = 1500;

export class Assistant {
  private listener: VoiceListener | null = null;
  private config: Config | null = null;
  private active = false;
  private phase: Phase = "off";
  private abort: AbortController | null = null;
  private speech: Speech | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped by `cancel`, so a late answer of a cancelled command is dropped. */
  private turn = 0;

  constructor(private deps: AssistantDeps) {}

  get current(): Phase {
    return this.phase;
  }

  /** Whether the settings let it listen at all. */
  static ready(config: Config | null): boolean {
    return !!config && config.enabled && !!config.model && config.wake_words.length > 0;
  }

  configure(config: Config) {
    this.config = config;
    this.listener?.update(config);
    void this.sync();
  }

  /** On while this tab leads, the settings allow it and nobody else holds the microphone. */
  setActive(active: boolean) {
    this.active = active;
    void this.sync();
  }

  private async sync() {
    const want = this.active && Assistant.ready(this.config);
    if (!want) {
      if (this.listener) {
        this.cancel();
        this.listener.stop();
        this.listener = null;
      }
      this.set("off");
      return;
    }
    if (this.listener) return;
    const listener = new VoiceListener(
      this.config!,
      this.deps.transcribe,
      {
        onState: (state, detail) => this.onListener(state, detail),
        onCommand: (command) => void this.handle(command),
        onLevel: (level) => (this.phase === "listening" || this.phase === "idle") && this.deps.onLevel(level),
      },
      this.deps.openMic,
    );
    this.listener = listener;
    try {
      await listener.start();
    } catch (error) {
      if (this.listener === listener) this.listener = null;
      this.set("error", error instanceof Error ? error.message : String(error));
    }
  }

  private onListener(state: VoiceState, detail?: string) {
    if (this.phase === "thinking" || this.phase === "speaking") return;
    if (state === "listening") this.set("idle");
    else if (state === "heard" || state === "recording") this.set("listening", this.deps.t("overlay.listening"));
    else if (state === "transcribing") this.set("thinking", this.deps.t("overlay.transcribing"));
    else if (state === "error") this.fail(detail ?? "");
  }

  private set(phase: Phase, detail = "", text = "") {
    this.phase = phase;
    this.deps.onPhase(phase, detail, text);
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private back() {
    this.clearTimer();
    this.listener?.pause(false);
    this.set(this.listener ? "idle" : "off");
  }

  private fail(message: string) {
    this.clearTimer();
    this.set("error", message);
    this.timer = setTimeout(() => this.back(), ERROR_MS);
  }

  /** A transcribed command: to its target, then the answer spoken. */
  async handle(command: Command) {
    const config = this.config;
    if (!config) return;
    const turn = ++this.turn;
    this.clearTimer();
    this.listener?.pause(true);
    this.set("thinking", this.deps.t("overlay.thinking"), command.text);
    const abort = new AbortController();
    this.abort = abort;
    let reply = "";
    try {
      if (config.target.kind === "chat") {
        const answer = await this.deps.ask(command.text, { model: config.target.chat_model || undefined, signal: abort.signal });
        reply = answer.text;
      } else {
        const outcome = await this.deps.deliver(command, abort.signal);
        if (outcome.state === "error") throw new Error(outcome.error || this.deps.t("say.failed"));
        reply = this.outcomeLine(config.target, outcome);
      }
    } catch (error) {
      if (turn !== this.turn) return;
      this.fail(error instanceof Error ? error.message : String(error));
      return;
    } finally {
      if (this.abort === abort) this.abort = null;
    }
    if (turn !== this.turn) return;
    await this.say(reply, turn);
  }

  /** What the assistant says after a plugin took the command. */
  private outcomeLine(target: Target, outcome: Delivered): string {
    if (target.kind === "harness") {
      let agent = "";
      try {
        agent = String((JSON.parse(outcome.result ?? "{}") as { id?: unknown }).id ?? "");
      } catch {
        agent = "";
      }
      return agent ? this.deps.t("say.agentStarted", { agent }) : this.deps.t("say.sent");
    }
    if (outcome.state === "sending") return this.deps.t("say.sending");
    return this.deps.t("say.sent");
  }

  /** Speaks `text` (a reply, or a plugin's `jarvis.say`), shown on the overlay meanwhile. */
  async say(text: string, turn = ++this.turn) {
    const config = this.config;
    if (!text.trim()) return this.back();
    this.clearTimer();
    this.listener?.pause(true);
    this.set("speaking", "", text);
    if (config?.speak !== false) {
      const speech = this.deps.speak(text, (level) => this.deps.onLevel(level));
      this.speech = speech;
      await speech.done;
      if (this.speech === speech) this.speech = null;
    }
    if (turn !== this.turn) return;
    this.timer = setTimeout(() => this.back(), LINGER_MS);
  }

  /** Stops what is under way: the request, the voice, the recording. */
  cancel() {
    this.turn += 1;
    this.abort?.abort();
    this.abort = null;
    this.speech?.stop();
    this.speech = null;
    this.listener?.cancel();
    this.back();
  }

  dispose() {
    this.cancel();
    this.clearTimer();
    this.listener?.stop();
    this.listener = null;
  }
}
