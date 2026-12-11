/**
 * Experimental, append-only micro-turn conversation. The microphone owner
 * supplies frames; this module samples a rolling window and serializes both
 * transcription and model-agnostic LLM turn requests so a slow tick is never queued.
 *
 * The person's sentence is gathered from the stable words; after a pause of
 * `commandSilenceSeconds` it goes to `onUtterance`, the assistant's normal
 * command path (routines, then the Chat), and the call keeps quiet while
 * `busy` says that command is under way, so the two never talk over each
 * other. `<no voice>` is the model's silence marker, never shown.
 */
import { concat, encodeWav, SAMPLE_RATE } from "./audio";
import { isHallucination } from "./listener";
import { primaryLanguage, speechMessage } from "./language";
import { StreamAgreement } from "./stream";
import type { Speech } from "./speak";
import type { Transcript } from "../host/runtime";

export const AUDIO_WINDOW_SECONDS = 3.5;
export const NO_VOICE = "<no voice>";
export const LISTEN = "<listen>";
export const NO_VOICE_END_SECONDS = 20;
const SPEECH_BATCH_MS = 180;

export type MicroturnMessage = { role: "system" | "user" | "assistant"; content: string };
export type TurnRequest = {
  messages: MicroturnMessage[];
  max_tokens: 16;
  temperature: 0;
  session_id: string;
  listen_threshold: number;
  listen_prefix: "<";
};
export type TurnResponse = {
  text?: string;
  listen?: boolean;
  p_listen?: number;
  attempts?: number;
  top?: Array<{ token: string; logprob: number }>;
  prompt_tokens?: number;
  cached_tokens?: number;
  completion_tokens?: number;
  timings?: { total_ms?: number; prompt_ms?: number; decode_ms?: number };
  error?: string;
};
export type MicroturnStatus = "listening" | "thinking" | "speaking";

export type MicroturnOptions = {
  sttModel: string;
  language: string;
  tickSeconds: number;
  listenThreshold: number;
  maxWords: number;
  sessionId: string;
  initialText?: string;
  maxSilenceSeconds?: number;
  /** The pause that ends the person's sentence and hands it to `onUtterance`. */
  commandSilenceSeconds?: number;
};

export type MicroturnDeps = {
  transcribe: (file: Blob, model: string, language: string) => Promise<Transcript>;
  call: (request: TurnRequest, signal: AbortSignal) => Promise<TurnResponse>;
  speak: (text: string, onLevel: (level: number) => void) => Speech;
  speakEnabled?: () => boolean;
  setEcho: (enabled: boolean) => void;
  onStatus: (status: MicroturnStatus, text?: string) => void;
  onTranscript: (text: string) => void;
  onError: (error: Error) => void;
  onEnd: (reason: "cancelled" | "goodbye" | "silence" | "error") => void;
  onLevel: (level: number) => void;
  isEcho?: (text: string) => boolean;
  /** A whole sentence the person said, after a pause: a command for the assistant. */
  onUtterance?: (text: string) => void;
  /** A command of the person is being answered: the call adds nothing meanwhile. */
  busy?: () => boolean;
};

export function microturnSystemPrompt(language: string, tickSeconds: number, maxWords: number): string {
  const instruction = speechMessage(language, "say.language", { language });
  if (primaryLanguage(language) === "pt") {
    return `Esta é uma chamada ao vivo. Você e a pessoa podem falar ao mesmo tempo. A cada ${tickSeconds} segundos, você recebe um fragmento da transcrição contínua do microfone ou <no voice> quando não houver fala. Responda com até ${maxWords} palavras novas para dizer agora, ou exatamente <listen> para não acrescentar nada. Cada fragmento é uma atualização, não um turno completo. Use interjeições curtas raramente. Se a pessoa interromper, pare e responda <listen>. Avise imediatamente sobre qualquer perigo. Não use ferramentas. Responda somente com as palavras a dizer ou <listen>. ${instruction}`;
  }
  return `This is a live call. You and the user can speak at the same time. Every ${tickSeconds} seconds, you receive a streaming transcript fragment from the microphone, or <no voice> when there is no speech. Reply with up to ${maxWords} new words to say now, or exactly <listen> to add nothing. Treat each fragment as an update, not a complete turn. Use short fillers only rarely. If interrupted, stop and reply <listen>. Warn immediately about danger. Do not use tools. Reply only with words to say or <listen>. ${instruction}`;
}

function cleanForPrompt(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function normalized(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Spoken farewells end the call, including those Whisper also hallucinates for silence. */
export function isGoodbye(text: string): boolean {
  const said = ` ${normalized(text)} `;
  return [
    " tchau ", " adeus ", " ate mais ", " ate logo ", " ate a proxima ",
    " bye ", " goodbye ", " farewell ", " see you ", " talk to you later ",
  ].some((phrase) => said.includes(phrase));
}

/** Keep the spoken response within the configured word budget, even if the model ignores its prompt. */
export function limitReplyWords(text: string, maxWords: number): string {
  const clean = cleanForPrompt(text).replace(/^<listen>\s*/i, "").trim();
  const words = clean.match(/\S+/gu) ?? [];
  return words.slice(0, Math.max(1, Math.floor(maxWords))).join(" ");
}

function requestText(response: TurnResponse): string {
  return typeof response.text === "string" ? response.text.trim() : "";
}

/** Classify node errors so the live call can explain the two common setup failures. */
export function turnErrorKind(message: string): "noModel" | "turnUnsupported" | null {
  const text = message.toLowerCase();
  const refersToModel = /\bmodels?\b|\bllm\b/.test(text);
  const modelMissing = /\b(no|none|missing|unavailable|not found|not configured|not served|not serving)\b/.test(text);
  if (refersToModel && modelMissing) return "noModel";

  const refersToTurnRoute = /\bturn\b|\broute\b/.test(text);
  const routeUnsupported = /\b(unsupported|not supported|does not support|doesn't support|not found|not available|unavailable|unknown|no route)\b/.test(text);
  if (refersToTurnRoute && routeUnsupported) return "turnUnsupported";
  return null;
}

function isListen(response: TurnResponse, text: string): boolean {
  return response.listen === true || /^<listen\s*>/i.test(text);
}

export class MicroturnSession {
  private active = false;
  private ring: Float32Array[] = [];
  private ringVoice: boolean[] = [];
  private ringSamples = 0;
  private tickHasVoice = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private transcribing = false;
  private turnInFlight = false;
  private pending: string[] = [];
  private messages: MicroturnMessage[] = [];
  private agreement = new StreamAgreement();
  private silenceSeconds = 0;
  private speechQueue: string[] = [];
  private speechTimer: ReturnType<typeof setTimeout> | null = null;
  private speech: Speech | null = null;
  private speaking = false;
  private echoTimer: ReturnType<typeof setTimeout> | null = null;
  private turnAbort: AbortController | null = null;
  private status: MicroturnStatus = "listening";
  private lastShown = "";
  private spoken: Array<{ text: string; at: number }> = [];
  /** The stable words of the sentence the person is saying. */
  private utterance: string[] = [];

  constructor(private options: MicroturnOptions, private deps: MicroturnDeps) {}

  get running(): boolean {
    return this.active;
  }

  get history(): readonly MicroturnMessage[] {
    return this.messages;
  }

  get currentStatus(): MicroturnStatus {
    return this.status;
  }

  recentlySpoken(): string[] {
    const now = Date.now();
    this.spoken = this.spoken.filter((item) => now - item.at < 15_000);
    return this.spoken.map((item) => item.text);
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    const tick = Math.min(3, Math.max(0.2, this.options.tickSeconds || 0.6));
    this.messages = [{
      role: "system",
      content: microturnSystemPrompt(this.options.language, tick, this.options.maxWords),
    }];
    if (this.options.initialText?.trim()) {
      this.agreement.seed(this.options.initialText, true);
      this.queueInput(this.options.initialText);
      this.utterance.push(cleanForPrompt(this.options.initialText));
      this.deps.onTranscript(this.options.initialText);
    }
    this.setStatus("listening");
    this.timer = setInterval(() => void this.tick(), tick * 1000);
  }

  /** Receives one microphone frame and its existing listener/echo threshold result. */
  frame(frame: Float32Array, hasVoice: boolean): void {
    if (!this.active || frame.length === 0) return;
    const copy = frame.slice();
    this.ring.push(copy);
    this.ringVoice.push(hasVoice);
    this.tickHasVoice ||= hasVoice;
    this.ringSamples += copy.length;
    const limit = Math.round(AUDIO_WINDOW_SECONDS * SAMPLE_RATE);
    while (this.ringSamples > limit && this.ring.length > 1) {
      this.ringSamples -= this.ring.shift()!.length;
      this.ringVoice.shift();
    }
  }

  /** One fixed-period iteration; public for deterministic tests. */
  async tick(): Promise<void> {
    if (!this.active || this.transcribing) return;
    const sliceHadVoice = this.tickHasVoice;
    this.tickHasVoice = false;
    const tickSeconds = Math.min(3, Math.max(0.2, this.options.tickSeconds || 0.6));
    // while a command is answered the call waits for it, silence included
    if (sliceHadVoice || this.deps.busy?.()) this.silenceSeconds = 0;
    else this.silenceSeconds += tickSeconds;

    // Keep transcribing the overlapping tail for local agreement, even when
    // the current 600 ms slice is quiet. This stabilizes short phrases.
    if (!this.ringVoice.some(Boolean)) {
      this.agreement.accept("");
      this.queueInput(NO_VOICE);
      this.flushUtterance(tickSeconds);
      if (this.silenceSeconds >= (this.options.maxSilenceSeconds ?? NO_VOICE_END_SECONDS) && !this.isTalking()) {
        this.finish("silence");
        return;
      }
      await this.runTurn();
      return;
    }

    this.transcribing = true;
    this.setStatus("thinking");
    try {
      const transcript = await this.deps.transcribe(
        encodeWav(concat(this.ring)),
        this.options.sttModel,
        primaryLanguage(this.options.language),
      );
      if (!this.active) return;
      const raw = cleanForPrompt(transcript.text ?? "");
      const goodbyeCandidate = isGoodbye(raw);
      const ignored = this.deps.isEcho?.(raw) || (isHallucination(raw) && !goodbyeCandidate);
      const stable = ignored ? "" : this.agreement.accept(raw);
      if (ignored) this.agreement.accept("");
      const fragment = stable || NO_VOICE;
      this.queueInput(fragment);
      if (stable && isGoodbye(stable)) {
        this.finish("goodbye");
        return;
      }
      if (stable) {
        this.utterance.push(stable);
        this.deps.onTranscript(this.utterance.join(" "));
      }
      this.flushUtterance(tickSeconds);
      if (this.silenceSeconds >= (this.options.maxSilenceSeconds ?? NO_VOICE_END_SECONDS) && !this.isTalking()) {
        this.finish("silence");
        return;
      }
    } catch (error) {
      if (this.active) this.fail(error);
      return;
    } finally {
      this.transcribing = false;
    }
    if (this.active) await this.runTurn();
  }

  /**
   * After the pause that ends a sentence, the sentence goes to the assistant
   * as a command. Two ticks at least: the rolling window's last words are
   * stable only once two transcriptions agree on them.
   */
  private flushUtterance(tickSeconds: number): void {
    if (!this.deps.onUtterance) return;
    const pause = Math.max(this.options.commandSilenceSeconds ?? 1.2, tickSeconds * 2);
    if (this.utterance.length === 0 || this.silenceSeconds < pause) return;
    const text = this.utterance.join(" ").trim();
    this.utterance = [];
    if (!text || isHallucination(text)) return;
    // the call itself does not answer the command: the assistant does
    this.pending = [];
    this.stopSpeech();
    this.deps.onUtterance?.(text);
  }

  private queueInput(text: string): void {
    const clean = cleanForPrompt(text) || NO_VOICE;
    if (clean === NO_VOICE && this.pending.at(-1) === NO_VOICE) return;
    this.pending.push(clean);
  }

  private async runTurn(): Promise<void> {
    if (!this.active || this.turnInFlight || this.pending.length === 0) return;
    if (this.deps.busy?.()) {
      // a command is being answered: what was heard meanwhile is not a turn
      this.pending = [];
      return;
    }
    const content = this.pending.splice(0).join(" ").replace(/(?:<no voice>\s*){2,}/g, `${NO_VOICE} `).trim();
    this.messages.push({ role: "user", content: content || NO_VOICE });
    this.turnInFlight = true;
    const abort = new AbortController();
    this.turnAbort = abort;
    this.setStatus("thinking");
    try {
      const answer = await this.deps.call({
        messages: this.messages.map((message) => ({ ...message })),
        max_tokens: 16,
        temperature: 0,
        session_id: this.options.sessionId,
        listen_threshold: Math.min(1, Math.max(0, this.options.listenThreshold)),
        listen_prefix: "<",
      }, abort.signal);
      if (!this.active) return;
      if (answer.error) throw new Error(answer.error);
      const text = requestText(answer);
      if (isListen(answer, text) || !text) {
        this.messages.push({ role: "assistant", content: LISTEN });
        this.stopSpeech();
      } else {
        const words = limitReplyWords(text, this.options.maxWords);
        this.messages.push({ role: "assistant", content: words || LISTEN });
        if (words) {
          this.lastShown = words;
          this.deps.onTranscript(words);
          if (this.deps.speakEnabled?.()) this.spoken.push({ text: words, at: Date.now() });
          this.enqueueSpeech(words);
        }
      }
    } catch (error) {
      if (this.active && !abort.signal.aborted) this.fail(error);
      return;
    } finally {
      if (this.turnAbort === abort) this.turnAbort = null;
      this.turnInFlight = false;
    }
    if (!this.active) return;
    if (this.pending.length > 0) void this.runTurn();
    else if (!this.speaking && this.speechQueue.length === 0) this.setStatus("listening", this.lastShown);
  }

  private enqueueSpeech(text: string): void {
    if (!this.deps.speakEnabled?.()) {
      this.setStatus("listening", text);
      return;
    }
    this.speechQueue.push(text);
    if (this.speechTimer) clearTimeout(this.speechTimer);
    this.speechTimer = setTimeout(() => {
      this.speechTimer = null;
      void this.playQueued();
    }, SPEECH_BATCH_MS);
  }

  private async playQueued(): Promise<void> {
    if (!this.active || this.speaking || this.speechQueue.length === 0) return;
    const phrase = this.speechQueue.splice(0).join(" ");
    this.speaking = true;
    this.deps.setEcho(true);
    this.setStatus("speaking", phrase);
    const speech = this.deps.speak(phrase, this.deps.onLevel);
    this.speech = speech;
    await speech.done;
    if (this.speech !== speech) return;
    this.speech = null;
    this.speaking = false;
    if (this.echoTimer) clearTimeout(this.echoTimer);
    this.echoTimer = setTimeout(() => {
      this.echoTimer = null;
      if (this.active && !this.speaking) this.deps.setEcho(false);
    }, 600);
    if (this.speechQueue.length > 0) {
      this.setStatus("listening", this.lastShown);
      void this.playQueued();
    } else if (this.active) {
      this.setStatus("listening", this.lastShown);
    }
  }

  private isTalking(): boolean {
    return this.speaking || this.speechQueue.length > 0;
  }

  private setStatus(status: MicroturnStatus, text = this.lastShown): void {
    this.status = status;
    this.deps.onStatus(status, text);
  }

  private stopSpeech(): void {
    this.speechQueue = [];
    if (this.speechTimer) clearTimeout(this.speechTimer);
    this.speechTimer = null;
    if (this.echoTimer) clearTimeout(this.echoTimer);
    this.echoTimer = null;
    const speech = this.speech;
    this.speech = null;
    this.speaking = false;
    speech?.stop();
    this.deps.setEcho(false);
    this.setStatus("listening", this.lastShown);
  }

  private fail(error: unknown): void {
    const message = error instanceof Error ? error : new Error(String(error));
    this.deps.onError(message);
    this.finish("error");
  }

  private finish(reason: "cancelled" | "goodbye" | "silence" | "error"): void {
    if (!this.active) return;
    this.active = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.turnAbort) this.turnAbort.abort();
    this.turnAbort = null;
    this.stopSpeech();
    this.ring = [];
    this.ringVoice = [];
    this.ringSamples = 0;
    this.tickHasVoice = false;
    this.pending = [];
    this.utterance = [];
    this.deps.onEnd(reason);
  }

  stop(): void {
    this.finish("cancelled");
  }
}
