/**
 * The assistant, without React: it listens (`listener.ts`), hands each
 * command to its target, and speaks the outcome, as a conversation.
 *
 * - The wake word opens a conversation; after that, for `follow_up_s`
 *   seconds after the last reply, any speech is a command (no wake word).
 * - It keeps listening while it thinks and speaks. A command heard while it
 *   speaks lets the sentence being said end, drops the rest of that reply and
 *   goes to the target at once; the requests run one after the other, so the
 *   Chat sees the turns in order.
 * - What the microphone hears of its own voice is dropped: the listener asks
 *   for a louder voice while it speaks, and a command that repeats what it
 *   just said is ignored.
 * - To the Chat it sends an instruction asking for short spoken replies
 *   (`brief`, or the operator's own `instructions`).
 *
 * Its phase drives the screens: `idle` (waiting for the wake word),
 * `listening` (a command being recorded, or a conversation open), `thinking`
 * (transcribing, or a request under way), `speaking`, `error` (said for a
 * moment). `cancel` (Esc, a click) stops everything and ends the conversation.
 */
import { VoiceListener, type Command, type VoiceSettings, type VoiceState } from "./listener";
import type { Microphone } from "./audio";
import type { Phase } from "./channel";
import { hasVoice, voicePart, voiceSoFar, type Speech } from "./speak";
import type { ChatAnswer, Transcript } from "../host/runtime";
import { StepNarrator } from "./steps";
import { primaryLanguage, speechMessage, voiceLocale } from "./language";
import { findRoutines, matchRoutine, stepText, type Routine } from "./routine";
import { MicroturnSession, turnErrorKind, type TurnRequest, type TurnResponse } from "./microturn";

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
  /** Ask the Chat for short spoken replies. */
  brief: boolean;
  /** The operator's own instruction, in place of the default short-reply one. */
  instructions: string;
  /** Seconds it keeps listening without the wake word after a reply; 0 = off. */
  follow_up_s: number;
  target: Target;
  /** Spoken phrases that run steps of their own (`routine.ts`). */
  routines: Routine[];
  /** Experimental full-duplex micro-turn mode (requires host SDK 16 and LLM turn support). */
  microturn_enabled: boolean;
  microturn_tick_s: number;
  microturn_listen_threshold: number;
  microturn_max_words: number;
};

/** The outcome of a delivery to a plugin (`rpc.delivery`). */
export type Delivered = { state: "sent" | "error" | "sending" | "unknown"; result?: string; error?: string };

export type AskOptions = {
  model?: string;
  system?: string;
  signal?: AbortSignal;
  /** The reply's text so far, while it is written (the Chat, host 14). */
  onProgress?: (text: string) => void;
  /**
   * What the person said, when `text` is a routine's request made for them:
   * the Chat shows this as their message and the request in a closed chip
   * (host 15). Empty: the chip alone (a second routine of the same phrase).
   */
  said?: string;
  /** Each tool call of the reply, by its OpenAI name, as the Chat starts it (host 15). */
  onTool?: (name: string) => void;
};

export type AssistantDeps = {
  transcribe: (file: Blob, model: string, language: string) => Promise<Transcript>;
  ask: (text: string, options: AskOptions) => Promise<ChatAnswer>;
  /** The model-agnostic host SDK 16 LLM `turn` call. */
  microturnCall?: (request: TurnRequest, signal: AbortSignal) => Promise<TurnResponse>;
  /** Sends the command to a plugin and resolves with how it went. */
  deliver: (command: Command, signal: AbortSignal) => Promise<Delivered>;
  speak: (text: string, onLevel: (level: number) => void) => Speech;
  /** Phase, a line about it and the text to show (the command, the reply). */
  onPhase: (phase: Phase, detail: string, text: string) => void;
  onLevel: (level: number) => void;
  t: (key: string, values?: Record<string, unknown>) => string;
  panelLocale?: () => string;
  openMic?: () => Promise<Microphone>;
  /**
   * The Chat tells each tool call as it starts (host 15): the assistant says
   * the worthwhile ones itself (`steps.ts`) and the model is not asked to
   * announce them. Without it the model announces each call in text.
   */
  toolSteps?: boolean;
  /** The POM event trace (`host/trace.ts`): what it heard and what it ran. */
  trace?: (kind: string, summary: string, payload?: Record<string, unknown>) => void;
};

/** How long an error stays on screen. */
export const ERROR_MS = 4000;
/** How long the echo guard lasts after it stopped speaking (the room's tail). */
export const ECHO_TAIL_MS = 600;
/** A fast answer needs no spoken filler. */
export const WAIT_CUE_MS = 1500;
type Cue = "wake" | "wait";
const CUE_COUNT = 4;

/** How long what it said counts as a possible echo. */
const SPOKEN_MEMORY_MS = 15_000;
/** What it said stays in its history this long: a sentence said again inside it is skipped. */
export const REPEAT_WINDOW_MS = 120_000;
/** At most this many of the latest things it said go with a command, so the model does not repeat them. */
const RECENT_IN_INSTRUCTION = 8;

/** Lowercase words without accents or punctuation, for comparing what was said. */
export function words(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1);
}

/** Whether `heard` is mostly what the assistant itself said (its voice in the microphone). */
export function isEcho(heard: string, said: string[]): boolean {
  const mine = new Set(said.flatMap(words));
  const list = words(heard);
  if (list.length === 0 || mine.size === 0) return false;
  const shared = list.filter((w) => mine.has(w)).length;
  return list.length <= 2 ? shared === list.length : shared / list.length >= 0.7;
}

/**
 * Whether `sentence` says again what one of `said` already said: the same
 * words, give or take a few ("Vou dar mais um tempo para o agente." and
 * "Vou dar mais um tempinho ao agente."). A sentence of one word ("Pronto.")
 * is never a repeat.
 */
export function isRepeat(sentence: string, said: string[]): boolean {
  const mine = new Set(words(sentence));
  if (mine.size < 2) return false;
  return said.some((earlier) => {
    const theirs = new Set(words(earlier));
    if (theirs.size < 2) return false;
    const shared = [...mine].filter((w) => theirs.has(w)).length;
    return shared / Math.max(mine.size, theirs.size) >= 0.7;
  });
}

/** `text` cut after each sentence end (`.`, `!`, `?`, `…` then a space), each piece as written. */
export function splitSaid(text: string): string[] {
  return text
    .replace(/([.!?…])\s+/g, "$1\n")
    .split("\n")
    .map((part) => part.trim())
    .filter(Boolean);
}

/** How long a reply that is not said aloud stays on screen. */
export function readingMs(text: string): number {
  return Math.min(10_000, Math.max(2500, text.length * 60));
}

/** A reply shown, not said: it lasts `ms`, and ends early like a speech. */
function silent(ms: number): Speech {
  let end: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    end = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  return { done, stop: end, finish: end };
}

export class Assistant {
  private listener: VoiceListener | null = null;
  private config: Config | null = null;
  private active = false;
  private phase: Phase = "off";
  private detail = "";
  private shown = "";
  /** Bumped by `cancel`: work of an older generation is dropped. */
  private generation = 0;

  private recording = false;
  private transcribing = 0;
  private commands: Command[] = [];
  private working = false;
  private abort: AbortController | null = null;
  private replies: string[] = [];
  private speaking = false;
  private speech: Speech | null = null;
  private spoken: Array<{ text: string; at: number }> = [];
  private echoTimer: ReturnType<typeof setTimeout> | null = null;
  private waitTimer: ReturnType<typeof setTimeout> | null = null;
  private playingCue = false;
  private spokenCues: Array<{ text: string; at: number }> = [];
  private cueChoices: Record<Cue, { remaining: number[]; last: number }> = {
    wake: { remaining: [], last: -1 },
    wait: { remaining: [], last: -1 },
  };

  private conversation = false;
  private followTimer: ReturnType<typeof setTimeout> | null = null;
  private error = "";
  private errorTimer: ReturnType<typeof setTimeout> | null = null;
  private microturn: MicroturnSession | null = null;
  private microturnSpeaking = false;

  constructor(private deps: AssistantDeps) {}

  get speechLocale(): string {
    return voiceLocale(this.config?.language, this.deps.panelLocale?.());
  }

  private speechText = (key: string, values?: Record<string, unknown>) =>
    speechMessage(this.speechLocale, key, values);

  get current(): Phase {
    return this.phase;
  }

  get inConversation(): boolean {
    return this.conversation;
  }

  /** Whether the settings let it listen at all. */
  static ready(config: Config | null): boolean {
    return !!config && config.enabled && !!config.model && config.wake_words.length > 0;
  }

  configure(config: Config) {
    this.config = config;
    this.listener?.update(config);
    if (!config.speak && this.playingCue) this.speech?.stop();
    if (!config.microturn_enabled) this.microturn?.stop();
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
      this.refresh();
      return;
    }
    if (this.listener) return;
    const listener = new VoiceListener(
      this.config!,
      (file, model, language) =>
        this.deps.transcribe(file, model, primaryLanguage(voiceLocale(language, this.deps.panelLocale?.()))),
      {
        onState: (state, detail) => this.onListener(state, detail),
        onCommand: (command) => this.onCommand(command),
        onWake: (_word, rest) => {
          if (this.config?.microturn_enabled && this.deps.microturnCall) this.startMicroturn(rest);
          else if (!rest && !this.working && !this.recording && !this.transcribing) this.playCue("wake");
        },
        onLevel: (level) => !this.speaking && !this.microturnSpeaking && this.deps.onLevel(level),
      },
      this.deps.openMic,
    );
    this.listener = listener;
    try {
      await listener.start();
      listener.setConversation(this.conversation);
    } catch (error) {
      if (this.listener === listener) this.listener = null;
      this.fail(error instanceof Error ? error.message : String(error));
    }
    this.refresh();
  }

  private onListener(state: VoiceState, detail?: string) {
    if (state === "heard" || state === "recording") {
      this.recording = !this.microturn;
      if (state === "heard" && !this.microturn) this.openConversation();
    } else if (state === "transcribing") {
      this.recording = false;
      this.transcribing += 1;
    } else if (state === "listening") {
      // after a transcription that held no command, or a fresh start
      this.recording = false;
      this.transcribing = Math.max(0, this.transcribing - 1);
      this.idleSoon();
    } else if (state === "error") {
      this.recording = false;
      this.transcribing = 0;
      this.fail(detail ?? "");
    }
    this.refresh();
  }

  /** The phase from what is under way, the most visible first. */
  private refresh() {
    let phase: Phase;
    let detail = "";
    if (this.error) {
      phase = "error";
      detail = this.error;
    } else if (this.microturn?.running && !this.speaking && !this.working) {
      // a command of the call being answered shows as thinking or speaking below
      phase = this.microturn.currentStatus;
      detail = this.deps.t(`overlay.${phase === "listening" ? "listening" : phase === "thinking" ? "thinking" : "speaking"}`);
    } else if (this.speaking) {
      phase = "speaking";
    } else if (this.working || this.transcribing > 0) {
      phase = "thinking";
      detail = this.deps.t(this.working ? "overlay.thinking" : "overlay.transcribing");
    } else if (this.recording || (this.conversation && this.listener)) {
      phase = "listening";
      detail = this.deps.t("overlay.listening");
    } else {
      phase = this.listener ? "idle" : "off";
    }
    if (phase === "idle" || phase === "off") this.shown = "";
    if (phase === this.phase && detail === this.detail && phase !== "speaking" && phase !== "thinking") return;
    this.phase = phase;
    this.detail = detail;
    this.deps.onPhase(phase, detail, this.shown);
  }

  private show(text: string) {
    this.shown = text;
    this.deps.onPhase(this.phase, this.detail, text);
  }

  private fail(message: string) {
    if (this.errorTimer) clearTimeout(this.errorTimer);
    this.error = message || this.speechText("say.failed");
    this.refresh();
    this.errorTimer = setTimeout(() => {
      this.error = "";
      this.errorTimer = null;
      this.refresh();
      this.idleSoon();
    }, ERROR_MS);
  }

  // ── The conversation ──────────────────────────────────────────────────────

  private openConversation() {
    if (this.microturn?.running || !this.config || this.config.follow_up_s <= 0) return;
    this.conversation = true;
    this.listener?.setConversation(true);
    if (this.followTimer) clearTimeout(this.followTimer);
    this.followTimer = null;
  }

  private closeConversation() {
    this.conversation = false;
    this.listener?.setConversation(false);
    if (this.followTimer) clearTimeout(this.followTimer);
    this.followTimer = null;
    this.refresh();
  }

  /** Nothing under way: the conversation stays open `follow_up_s`, then waits for the wake word. */
  private idleSoon() {
    if (this.speaking || this.working || this.transcribing > 0 || this.recording || this.commands.length > 0) return;
    if (!this.conversation) return;
    if (this.followTimer) clearTimeout(this.followTimer);
    const seconds = this.config?.follow_up_s ?? 0;
    this.followTimer = setTimeout(() => this.closeConversation(), seconds * 1000);
  }

  // ── Experimental full-duplex call ─────────────────────────────────────────

  private startMicroturn(initialText: string) {
    if (!this.config?.microturn_enabled || !this.deps.microturnCall || this.microturn?.running) return;
    const config = this.config;
    const bytes = new Uint8Array(12);
    try {
      globalThis.crypto?.getRandomValues?.(bytes);
    } catch {
      // Older embedded browsers may not expose secure random values.
    }
    const random = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const callId = random && !/^0+$/.test(random) ? random : `${Date.now()}-${Math.random()}`;
    let session!: MicroturnSession;
    session = new MicroturnSession({
      sttModel: config.model,
      language: this.speechLocale,
      tickSeconds: config.microturn_tick_s,
      listenThreshold: config.microturn_listen_threshold,
      maxWords: config.microturn_max_words,
      sessionId: `jarvis-${callId}`,
      initialText,
      commandSilenceSeconds: config.silence_ms / 1000,
    }, {
      transcribe: this.deps.transcribe,
      call: this.deps.microturnCall,
      speak: this.deps.speak,
      speakEnabled: () => this.config?.speak !== false,
      setEcho: (enabled) => this.listener?.setEcho(enabled),
      onStatus: (status, text) => {
        this.microturnSpeaking = status === "speaking";
        if (text) this.shown = text;
        this.refresh();
      },
      onTranscript: (text) => this.show(text),
      onLevel: (level) => this.deps.onLevel(level),
      isEcho: (text) => isEcho(text, [...this.recentlySaid(), ...session.recentlySpoken()]),
      // A sentence said during the call is a command, as after the wake word:
      // routines first, else the target (the Chat). The call keeps quiet meanwhile.
      onUtterance: (text) => {
        if (this.microturn !== session) return;
        void this.handle({
          text,
          wake_word: this.config?.wake_words[0] ?? "",
          language: this.config?.language ?? "",
          duration: 0,
          at: new Date().toISOString(),
        });
      },
      busy: () => this.working || this.speaking || this.commands.length > 0 || this.replies.length > 0,
      onError: (error) => {
        const kind = turnErrorKind(error.message);
        const message = kind === "noModel"
          ? this.speechText("say.microturnNoModel")
          : kind === "turnUnsupported"
            ? this.speechText("say.microturnUnsupported")
            : this.speechText("say.microturnError", { error: error.message });
        this.fail(message);
        this.replies.push(message);
        void this.speakQueue();
      },
      onEnd: () => {
        if (this.microturn !== session) return;
        this.microturn = null;
        this.microturnSpeaking = false;
        this.listener?.setMicroturn(null);
        this.listener?.setConversation(false);
        this.recording = false;
        this.refresh();
      },
    });
    this.microturn = session;
    this.conversation = false;
    this.followTimer && clearTimeout(this.followTimer);
    this.followTimer = null;
    this.listener?.setConversation(false);
    this.listener?.setMicroturn((frame, hasVoice) => session.frame(frame, hasVoice));
    session.start();
    this.refresh();
  }

  /** Its history: what it said and when, for `REPEAT_WINDOW_MS`. */
  private history(within = REPEAT_WINDOW_MS): Array<{ text: string; at: number }> {
    const now = Date.now();
    this.spoken = this.spoken.filter((s) => now - s.at < REPEAT_WINDOW_MS);
    return this.spoken.filter((s) => now - s.at < within);
  }

  private recentlySaid(): string[] {
    return this.history(SPOKEN_MEMORY_MS).map((s) => s.text);
  }

  /** A command the listener transcribed. */
  private onCommand(command: Command) {
    this.transcribing = Math.max(0, this.transcribing - 1);
    // Its own voice coming back through the microphone. Checked whenever the
    // command arrives: the transcription ends after the speech did, so a check
    // only while speaking let the echo through as a new request.
    // The wake recording itself may contain the greeting, even though it
    // already has a wake word. Check each cue on its own, not their combined vocabulary.
    if (this.spokenCues.some(({ text, at }) => Date.now() - at < SPOKEN_MEMORY_MS && isEcho(command.text, [text]))
      || (!command.wake_word && isEcho(command.text, this.recentlySaid()))) {
      this.refresh();
      this.idleSoon();
      return;
    }
    void this.handle(command);
  }

  /** A command to its target; a reply under way ends its sentence and gives way. */
  async handle(command: Command) {
    if (!this.config) return;
    this.openConversation();
    this.replies = [];
    this.clearWaitCue();
    if (this.playingCue) this.speech?.stop();
    else this.speech?.finish?.();
    this.commands.push(command);
    this.deps.trace?.("jarvis.command", `command: "${command.text}" (${this.commands.length} queued, ${this.working ? "busy" : "free"})`, {
      text: command.text,
      wake_word: command.wake_word,
      queued: this.commands.length,
      working: this.working,
    });
    this.show(command.text);
    this.refresh();
    await this.work();
  }

  private async work() {
    if (this.working) return;
    this.working = true;
    const generation = this.generation;
    try {
      while (this.commands.length > 0 && generation === this.generation) {
        const command = this.commands.shift()!;
        const config = this.config!;
        this.refresh();
        const abort = new AbortController();
        this.abort = abort;
        if (config.speak && !this.microturn?.running) {
          this.waitTimer = setTimeout(() => {
            this.waitTimer = null;
            if (!this.recording && !this.transcribing) this.playCue("wait");
          }, WAIT_CUE_MS);
        }
        try {
          let reply: string;
          // the spoken text already queued while the reply was written
          let said = "";
          const sayNew = (spoken: string) => {
            // a reply rewritten mid-way (a new tool round) is not a prefix: wait for the end
            if (!spoken.startsWith(said) || spoken.length === said.length) return;
            const fresh = spoken.slice(said.length).trim();
            said = spoken;
            if (fresh) this.replies.push(fresh);
            void this.speakQueue();
          };
          const routine = matchRoutine(command.text, config.routines ?? [], config.sensitivity);
          const named = routine ? [] : findRoutines(command.text, config.routines ?? [], config.sensitivity);
          this.deps.trace?.(
            "jarvis.understood",
            routine
              ? `routine "${routine.routine.name || routine.routine.phrases[0]}" (rest: "${routine.rest}")`
              : named.length > 0
                ? `${named.length} routines: ${named.map((r) => r.name || r.phrases[0]).join(", ")}`
                : `to ${config.target.kind === "chat" ? "the Chat" : config.target.code || config.target.kind}`,
            {
              text: command.text,
              routine: routine ? routine.routine.name || routine.routine.phrases[0] : null,
              routines: named.map((r) => r.name || r.phrases[0]),
              target: config.target,
            },
          );
          if (routine) {
            reply = await this.runRoutine(routine.routine, routine.rest, command, abort.signal, { shown: false });
          } else if (named.length > 0) {
            // Several routines named in one command run at the same time; their answers are said in order.
            // what was said shows once in the Chat; every routine's request goes in a chip
            const said = { shown: false };
            const replies = await Promise.all(named.map((r) => this.runRoutine(r, "", command, abort.signal, said)));
            reply = joinReplies(replies);
          } else if (config.target.kind === "chat") {
            const steps = new StepNarrator(this.speechText);
            const answer = await this.deps.ask(command.text, {
              model: config.target.chat_model || undefined,
              system: this.instruction(config),
              signal: abort.signal,
              // What it says ([voice] parts) is said sentence by sentence while it is written.
              onProgress: (text) => {
                if (generation !== this.generation || this.commands.length > 0 || this.abort !== abort) return;
                sayNew(voiceSoFar(text));
              },
              // A few of the tools it runs are said, not each one (`steps.ts`).
              onTool: (name) => {
                if (generation !== this.generation || this.commands.length > 0 || this.abort !== abort) return;
                const line = steps.heard(name);
                if (!line) return;
                this.replies.push(line);
                void this.speakQueue();
              },
            });
            reply = answer.text;
          } else {
            const outcome = await this.deps.deliver(command, abort.signal);
            if (outcome.state === "error") throw new Error(outcome.error || this.speechText("say.failed"));
            reply = this.outcomeLine(config.target, outcome);
          }
          // A newer command waits: this answer is already old.
          if (generation !== this.generation || this.commands.length > 0) continue;
          const spoken = voiceSoFar(reply, true);
          if (!spoken) {
            // No [voice] part: the whole reply, as before. An empty one: nothing new to say.
            if (!hasVoice(reply)) this.replies.push(voicePart(reply));
            void this.speakQueue();
          } else if (spoken.startsWith(said)) sayNew(spoken);
          else {
            // said part of a text the model rewrote: say the rest of the final one
            const rest = spoken.length > said.length ? spoken.slice(said.length).trim() : "";
            if (rest) this.replies.push(rest);
            void this.speakQueue();
          }
          this.deps.trace?.("jarvis.reply", `reply to "${command.text}": ${reply.slice(0, 300)}`, { text: command.text, reply });
        } catch (error) {
          this.deps.trace?.("jarvis.error", `"${command.text}": ${error instanceof Error ? error.message : String(error)}`, { text: command.text });
          if (generation !== this.generation) return;
          this.fail(error instanceof Error ? error.message : String(error));
        } finally {
          if (this.abort === abort) {
            this.clearWaitCue();
            this.abort = null;
          }
        }
      }
    } finally {
      if (generation === this.generation) {
        this.working = false;
        this.refresh();
        this.idleSoon();
      }
    }
  }

  /**
   * Runs a routine: each step goes to its own target, one after the other.
   * A Chat step is a Chat turn; the others go through the plugin
   * (`rpc.deliver` with the step's target). Answers what to say.
   */
  private async runRoutine(routine: Routine, rest: string, command: Command, signal: AbortSignal, said: { shown: boolean }): Promise<string> {
    let lastChat = "";
    const failed: string[] = [];
    for (const step of routine.steps) {
      const text = stepText(step, rest);
      if (!text) continue;
      this.deps.trace?.("jarvis.routine_step", `${routine.name || routine.phrases[0]} -> ${step.target.kind === "chat" ? "Chat" : step.target.code || step.target.kind}: "${text}"`, {
        routine: routine.name || routine.phrases[0],
        target: step.target,
        text,
      });
      if (step.target.kind === "chat") {
        // the routines run together: the first request to leave carries what was said
        const shown = said.shown;
        said.shown = true;
        const answer = await this.deps.ask(text, {
          model: step.target.chat_model || undefined,
          system: this.config ? this.instruction(this.config) : undefined,
          signal,
          said: shown ? "" : command.text,
        });
        lastChat = answer.text;
        continue;
      }
      const outcome = await this.deps.deliver({ ...command, text, target: step.target }, signal);
      if (outcome.state === "error") failed.push(outcome.error || step.target.code || step.target.kind);
    }
    if (failed.length > 0) throw new Error(this.speechText("say.routineFailed", { name: routine.name, error: failed[0] }));
    if (routine.reply.trim()) return routine.reply.trim();
    if (lastChat) return lastChat;
    return this.speechText("say.routineDone", { name: routine.name || routine.phrases[0] });
  }

  /** The instruction sent with a Chat turn. */
  instruction(config: Config): string {
    // The spoken part is marked, so the Chat keeps the whole answer and the
    // voice says only its short version (`voicePart`).
    const locale = voiceLocale(config.language, this.deps.panelLocale?.());
    const t = (key: string, values?: Record<string, unknown>) => speechMessage(locale, key, values);
    let voice = t(this.deps.toolSteps ? "say.voiceTag" : "say.voiceTagSteps");
    // What it said lately, with how long ago, so the model does not say it again.
    const now = Date.now();
    const recent = this.history().slice(-RECENT_IN_INSTRUCTION);
    if (recent.length > 0) {
      const list = recent.map((s) => `(${Math.round((now - s.at) / 1000)} s) ${s.text}`).join(" | ");
      voice = `${voice} ${t("say.recent", { list })}`;
    }
    const lead = config.instructions.trim() || (config.brief ? t("say.brief") : "");
    return [lead, voice, t("say.language", { language: locale })].filter(Boolean).join(" ");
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
      return agent ? this.speechText("say.agentStarted", { agent }) : this.speechText("say.sent");
    }
    if (outcome.state === "sending") return this.speechText("say.sending");
    return this.speechText("say.sent");
  }

  // ── Speaking ──────────────────────────────────────────────────────────────

  private clearWaitCue() {
    if (this.waitTimer !== null) clearTimeout(this.waitTimer);
    this.waitTimer = null;
  }

  /** Random draw without replacement, avoiding a repeat across rounds too. */
  private playCue(kind: Cue) {
    if (!this.config?.speak || this.error || this.speaking || this.replies.length || this.microturn?.running) return;
    const choice = this.cueChoices[kind];
    if (choice.remaining.length === 0) choice.remaining = Array.from({ length: CUE_COUNT }, (_, i) => i);
    const eligible = choice.remaining.filter((i) => i !== choice.last);
    const next = eligible[Math.floor(Math.random() * eligible.length)];
    const key = `say.cue.${kind}.${next}`;
    const text = this.speechText(key);
    if (!text || text === key) return;
    choice.last = next;
    choice.remaining = choice.remaining.filter((i) => i !== next);
    if (kind === "wake") this.openConversation();
    void this.speakQueue(text);
  }

  /** Speaks `text` (a plugin's `jarvis.say`) after what is being said. */
  async say(text: string) {
    if (!text.trim()) return;
    this.replies.push(voicePart(text));
    await this.speakQueue();
  }

  private async speakQueue(cue?: string) {
    if (this.replies.some((reply) => reply.trim())) {
      this.clearWaitCue();
      if (this.playingCue) this.speech?.stop();
    }
    if (this.speaking) return;
    const generation = this.generation;
    while ((cue || this.replies.length > 0) && generation === this.generation) {
      const isCue = cue !== undefined;
      const reply = cue ?? this.replies.shift()!;
      cue = undefined;
      const aloud = this.config?.speak !== false;
      // Ready-made cues rotate separately from the actual answer history.
      const earlier = aloud && !isCue ? this.history().map((s) => s.text) : [];
      const text = splitSaid(reply)
        .filter((sentence) => !isRepeat(sentence, earlier))
        .join(" ");
      if (!text) continue;
      this.speaking = true;
      if (this.echoTimer) clearTimeout(this.echoTimer);
      this.echoTimer = null;
      this.listener?.setEcho(true);
      this.show(text);
      this.refresh();
      if (isCue) {
        const now = Date.now();
        this.spokenCues = this.spokenCues.filter(({ at }) => now - at < SPOKEN_MEMORY_MS);
        this.spokenCues.push({ text, at: now });
      } else if (aloud) {
        for (const sentence of splitSaid(text)) this.spoken.push({ text: sentence, at: Date.now() });
      }
      const speech = aloud ? this.deps.speak(text, (level) => this.deps.onLevel(level)) : silent(readingMs(text));
      this.speech = speech;
      this.playingCue = isCue;
      await speech.done;
      if (this.speech === speech) {
        this.speech = null;
        this.playingCue = false;
      }
    }
    if (generation !== this.generation) return;
    this.speaking = false;
    // The room still rings for a moment: keep the guard up a little longer.
    this.echoTimer = setTimeout(() => {
      this.echoTimer = null;
      this.listener?.setEcho(false);
    }, ECHO_TAIL_MS);
    // Whatever it said, the person may answer: the conversation opens again
    // for `follow_up_s`. A reply that came later (the Chat's answer after a
    // plugin's event, a plugin's `jarvis.say`) used to find the window closed
    // and the answer needed the wake word.
    this.openConversation();
    this.refresh();
    this.idleSoon();
  }

  /**
   * Starts listening for a command now, without the wake word (a click on the
   * orb): what is under way (a reply being thought or said) stops first, and
   * the command is recorded as after a bare wake word, with no greeting - the
   * person is already looking at it. With the micro-turn call on, the call
   * starts. `false` when it cannot listen (off, paused, no model).
   */
  listenNow(): boolean {
    const config = this.config;
    if (!this.listener || !config) return false;
    if (this.recording) return true;
    if (this.speaking || this.working || this.transcribing > 0 || this.microturn || this.playingCue || this.error) {
      this.cancel();
    }
    if (config.microturn_enabled && this.deps.microturnCall) {
      this.startMicroturn("");
      this.refresh();
      return true;
    }
    return this.listener.listenNow(config.wake_words[0] ?? "");
  }

  /** Stops what is under way (the request, the voice, the recording) and ends the conversation. */
  cancel() {
    this.generation += 1;
    this.clearWaitCue();
    this.playingCue = false;
    this.microturn?.stop();
    this.microturn = null;
    this.microturnSpeaking = false;
    this.commands = [];
    this.replies = [];
    this.abort?.abort();
    this.abort = null;
    this.working = false;
    this.speech?.stop();
    this.speech = null;
    this.speaking = false;
    this.recording = false;
    this.transcribing = 0;
    if (this.echoTimer) clearTimeout(this.echoTimer);
    this.echoTimer = null;
    this.listener?.setEcho(false);
    this.listener?.cancel();
    this.error = "";
    if (this.errorTimer) clearTimeout(this.errorTimer);
    this.errorTimer = null;
    this.closeConversation();
  }

  dispose() {
    this.cancel();
    this.listener?.stop();
    this.listener = null;
  }
}

/**
 * The answers of routines run together, in order. Answers with `[voice]`
 * parts keep only those, so the spoken result is every routine's voice part.
 */
export function joinReplies(replies: string[]): string {
  const kept = replies.map((r) => r.trim()).filter(Boolean);
  if (kept.length <= 1) return kept[0] ?? "";
  if (!kept.some(hasVoice)) return kept.join("\n\n");
  return kept.map((r) => (hasVoice(r) ? r : `[voice]${r}[/voice]`)).join("\n\n");
}
