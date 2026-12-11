/**
 * The listening loop (moved from the Whisper plugin's screen). While idle it
 * keeps the last seconds of audio and, whenever someone speaks, transcribes a
 * short window and looks for the wake word. Once heard it records the command
 * until a silence (or the time limit), transcribes it and hands the text
 * over.
 *
 * In a conversation (`setConversation(true)`, after the assistant answered)
 * no wake word is needed: any speech starts a command. It keeps listening
 * while a command is transcribed and while the assistant speaks; then
 * (`setEcho(true)`) only a voice clearly louder than the assistant's own, as
 * the microphone hears it (`echoLevel`), counts, on top of the browser's echo
 * cancellation. `pause`
 * drops every frame (an enrollment holds the microphone).
 */
import { concat, encodeWav, loudness, openMicrophone, SAMPLE_RATE, type Microphone } from "./audio";
import { findWakeWord } from "./wake";
import type { Transcript } from "../host/runtime";

export type VoiceSettings = {
  wake_words: string[];
  variants: string[];
  model: string;
  language: string;
  silence_ms: number;
  max_seconds: number;
  sensitivity: number;
};

export type VoiceState = "off" | "listening" | "heard" | "recording" | "transcribing" | "error";

export type Command = {
  text: string;
  wake_word: string;
  language: string;
  duration: number;
  at: string;
  /** A routine step's own target (`rpc.deliver`); none takes the default one. */
  target?: import("./assistant").Target;
};

type Transcribe = (file: Blob, model: string, language: string) => Promise<Transcript>;

/** Seconds of audio the wake window holds. */
const WINDOW_S = 2.5;
/** How often a window is checked while someone speaks. */
const CHECK_EVERY_S = 1;
/** Audio kept before the onset of speech in a conversation, so the first syllable is not cut. */
const PRE_ROLL_S = 0.4;
/** Speech that starts a command in a conversation must last this long: one loud frame is noise. */
const ONSET_S = 0.15;
/** A command without the wake word needs this much speech, else it is not transcribed. */
const MIN_VOICED_S = 0.4;
/** How much louder than usual speech must be while the assistant itself speaks. */
const ECHO_FACTOR = 2.5;
/** ... and how much louder than its own voice as the microphone hears it. */
const ECHO_OVER = 2.5;

export type ListenerEvents = {
  onState: (state: VoiceState, detail?: string) => void;
  onCommand: (command: Command) => void;
  /** Wake match: the same Whisper window may already contain words after the wake word. */
  onWake?: (word: string, rest: string) => void;
  /** Loudness of every frame, 0..1, for the waves. */
  onLevel?: (level: number) => void;
};

export class VoiceListener {
  private mic: Microphone | null = null;
  private ring: Float32Array[] = [];
  private command: Float32Array[] = [];
  private state: VoiceState = "off";
  private busy = false;
  private paused = false;
  private sinceCheck = 0;
  private spokeSinceCheck = false;
  private quietFor = 0;
  private recordedFor = 0;
  private heardWord = "";
  private prefix = "";
  private conversation = false;
  private onsetFor = 0;
  private voicedFor = 0;
  private echo = false;
  private microturn: ((frame: Float32Array, hasVoice: boolean) => void) | null = null;
  /** The assistant's own voice as the microphone hears it (a slow-falling average). */
  private echoLevel = 0;

  constructor(
    private settings: VoiceSettings,
    private transcribe: Transcribe,
    private events: ListenerEvents,
    private openMic: () => Promise<Microphone> = openMicrophone,
  ) {}

  update(settings: VoiceSettings) {
    this.settings = settings;
  }

  /** Loudness above which a frame counts as speech; higher sensitivity, lower bar. */
  private get threshold(): number {
    const base = 0.03 - this.settings.sensitivity * 0.022;
    return this.echo ? Math.max(base * ECHO_FACTOR, this.echoLevel * ECHO_OVER) : base;
  }

  /** In a conversation any speech is a command; outside it the wake word is needed. */
  setConversation(open: boolean) {
    this.conversation = open;
  }

  /** The assistant is speaking: ask for a louder voice to start a command. */
  setEcho(on: boolean) {
    this.echo = on;
    if (!on) this.echoLevel = 0;
  }

  /** Routes frames to the experimental full-duplex loop while retaining this microphone. */
  setMicroturn(handler: ((frame: Float32Array, hasVoice: boolean) => void) | null) {
    this.microturn = handler;
    this.ring = [];
    this.command = [];
    this.sinceCheck = 0;
    this.spokeSinceCheck = false;
  }

  get inConversation(): boolean {
    return this.conversation;
  }

  get running(): boolean {
    return this.mic !== null;
  }

  async start() {
    if (this.mic) return;
    this.mic = await this.openMic();
    this.mic.onFrame((frame) => this.frame(frame));
    this.set("listening");
  }

  stop() {
    this.mic?.stop();
    this.mic = null;
    this.microturn = null;
    this.ring = [];
    this.command = [];
    this.set("off");
  }

  /** Drops the frames (the assistant thinks or speaks); `false` listens for the wake word again. */
  pause(paused: boolean) {
    this.paused = paused;
    this.ring = [];
    this.command = [];
    this.sinceCheck = 0;
    this.spokeSinceCheck = false;
    if (!paused && this.mic && this.state !== "listening") this.set("listening");
  }

  /**
   * Records a command now, as if `word` had just been heard (a click on the
   * orb): the same state a wake word match leaves, with nothing said after
   * it yet. `false` without a microphone.
   */
  listenNow(word: string): boolean {
    if (!this.mic || this.microturn) return false;
    if (this.state === "heard" || this.state === "recording") return true;
    this.paused = false;
    this.heardWord = word;
    this.prefix = "";
    this.command = [];
    this.recordedFor = 0;
    this.quietFor = 0;
    this.voicedFor = 0;
    this.onsetFor = 0;
    this.ring = [];
    this.sinceCheck = 0;
    this.spokeSinceCheck = false;
    this.set("heard", word);
    return true;
  }

  /** Back to waiting for the wake word, dropping a command being recorded. */
  cancel() {
    this.command = [];
    if (this.mic) this.set("listening");
  }

  private set(state: VoiceState, detail?: string) {
    this.state = state;
    this.events.onState(state, detail);
  }

  /** Exposed for tests: one frame of microphone audio. */
  frame(frame: Float32Array) {
    if (this.paused) return;
    const seconds = frame.length / SAMPLE_RATE;
    const level = loudness(frame);
    this.events.onLevel?.(Math.min(1, level * 8));
    const speaking = level > this.threshold;
    // What it hears of itself between a person's words: rises fast, falls slowly.
    if (this.echo && !speaking) this.echoLevel += (level - this.echoLevel) * (level > this.echoLevel ? 0.4 : 0.05);
    if (this.microturn) {
      this.microturn(frame, speaking);
      return;
    }
    if (this.state === "recording" || this.state === "heard") {
      this.command.push(frame);
      this.recordedFor += seconds;
      if (speaking) this.voicedFor += seconds;
      this.quietFor = speaking ? 0 : this.quietFor + seconds;
      const silent = this.quietFor * 1000 >= this.settings.silence_ms && this.recordedFor > 0.6;
      if (speaking && this.state === "heard") this.set("recording");
      if (silent || this.recordedFor >= this.settings.max_seconds) void this.finishCommand();
      return;
    }
    if (this.state !== "listening") return;
    this.ring.push(frame);
    let held = this.ring.reduce((n, f) => n + f.length, 0) / SAMPLE_RATE;
    while (held > WINDOW_S && this.ring.length > 1) {
      held -= this.ring.shift()!.length / SAMPLE_RATE;
    }
    this.onsetFor = speaking ? this.onsetFor + seconds : 0;
    if (this.conversation && this.onsetFor >= ONSET_S) {
      // No wake word in a conversation: the speech itself starts the command.
      const pre: Float32Array[] = [];
      let kept = 0;
      for (let i = this.ring.length - 1; i >= 0 && kept < PRE_ROLL_S; i -= 1) {
        pre.unshift(this.ring[i]);
        kept += this.ring[i].length / SAMPLE_RATE;
      }
      this.command = pre;
      this.recordedFor = kept;
      this.voicedFor = this.onsetFor;
      this.onsetFor = 0;
      this.quietFor = 0;
      this.heardWord = "";
      this.prefix = "";
      this.ring = [];
      this.set("recording");
      return;
    }
    this.sinceCheck += seconds;
    this.spokeSinceCheck ||= speaking;
    if (this.sinceCheck >= CHECK_EVERY_S && this.spokeSinceCheck && !this.busy) {
      this.sinceCheck = 0;
      this.spokeSinceCheck = false;
      void this.checkWindow(concat(this.ring));
    } else if (this.sinceCheck >= CHECK_EVERY_S) {
      this.sinceCheck = 0;
      this.spokeSinceCheck = false;
    }
  }

  private async checkWindow(samples: Float32Array) {
    const { wake_words, variants, model, language, sensitivity } = this.settings;
    if (!model || wake_words.length === 0) return;
    this.busy = true;
    try {
      const heard = await this.transcribe(encodeWav(samples), model, language);
      if (this.state !== "listening" || this.paused) return;
      const match = findWakeWord(heard.text, wake_words, variants, sensitivity);
      if (match) {
        this.heardWord = match.word;
        this.prefix = match.rest;
        this.command = [];
        this.recordedFor = 0;
        this.quietFor = 0;
        this.ring = [];
        this.events.onWake?.(match.word, match.rest);
        if (this.microturn) {
          // The wake window has already handed its post-wake words to the
          // micro-turn loop; do not later finish this as a VAD command.
          this.heardWord = "";
          this.prefix = "";
          this.set("listening");
          return;
        }
        this.set("heard", match.word);
      }
    } catch (error) {
      this.fail(error);
    } finally {
      this.busy = false;
    }
  }

  private async finishCommand() {
    const samples = concat(this.command);
    const prefix = this.prefix;
    let word = this.heardWord;
    const voiced = this.voicedFor;
    this.command = [];
    this.prefix = "";
    this.voicedFor = 0;
    if (!word && voiced < MIN_VOICED_S) {
      // a knock, a breath: nothing to transcribe (Whisper would make up words)
      this.state = "listening";
      this.ring = [];
      // the assistant counts transcriptions: open and close one
      this.events.onState("transcribing");
      this.events.onState("listening");
      return;
    }
    this.events.onState("transcribing");
    // Back to listening at once: the next command may start while this one
    // is transcribed.
    this.state = "listening";
    this.ring = [];
    const { model, language, wake_words, variants, sensitivity } = this.settings;
    try {
      const heard = await this.transcribe(encodeWav(samples), model, language);
      // what followed the wake word in its own window, then the recording
      // Silence after the wake word comes back as a made-up phrase ("Obrigado."):
      // a recording with almost no voice, or only such a phrase, adds nothing.
      const recorded = voiced < MIN_VOICED_S || isHallucination(heard.text) ? "" : heard.text.trim();
      let text = [prefix, recorded].filter(Boolean).join(" ");
      if (!word) {
        // In a conversation the wake word may still be said: drop it.
        const match = findWakeWord(text, wake_words, variants, sensitivity);
        // only when it opens the sentence ("Jarvis, ..."); the name alone is no command
        if (match && text.trim().length - match.rest.length <= match.word.length + 4) {
          word = match.word;
          text = match.rest;
          if (!text && this.mic) {
            // The person can call its name again during a follow-up, too.
            this.events.onState("listening");
            this.events.onWake?.(word, "");
            return;
          }
        }
      }
      // What Whisper writes for silence or noise is no command, wake word or not.
      if (text && !isSilenceMark(text) && !isHallucination(text)) {
        this.events.onCommand({
          text,
          wake_word: word,
          language: heard.language,
          duration: heard.duration,
          at: new Date().toISOString(),
        });
      } else if (this.mic) {
        this.events.onState("listening");
      }
    } catch (error) {
      this.fail(error);
    }
  }

  private fail(error: unknown) {
    this.set("error", error instanceof Error ? error.message : String(error));
    window.setTimeout(() => this.mic && this.state === "error" && this.set("listening"), 3000);
  }
}

/**
 * Whisper writes captions for silence or noise (`[MÚSICA DE FUNDO]`,
 * `(risos)`, `♪`); text made only of them is not a command.
 */
/**
 * Phrases Whisper writes for silence or noise (its training subtitles), in
 * the languages Jarvis is used in. Only checked for a command without the
 * wake word: said after "Jarvis", they are meant.
 */
const HALLUCINATIONS = [
  "tchau", "tchau tchau", "obrigado", "obrigada", "muito obrigado", "muito obrigada", "valeu",
  "ate a proxima", "ate mais", "ate logo", "e ai", "voce", "inscreva se", "legendas pela comunidade amara org",
  "thank you", "thanks", "thanks for watching", "thank you for watching", "bye", "goodbye", "you",
  "subtitles by the amara org community", "gracias", "adios", "hasta luego", "subtitulos por la comunidad de amara org",
];

function plain(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Whether `text` is only one of Whisper's made-up phrases for silence (`HALLUCINATIONS`). */
export function isHallucination(text: string): boolean {
  const said = plain(text);
  return said === "" || HALLUCINATIONS.includes(said);
}

export function isSilenceMark(text: string): boolean {
  const rest = text.replace(/\[[^\]]*\]?|\([^)]*\)?|[♪♫]|\*[^*\s]+\*/g, " ");
  return !/[\p{L}\p{N}]/u.test(rest);
}

/** One take of the enrollment: records until a silence after speech, at most `max_s`. */
export async function recordTake(sensitivity: number, max_s = 4): Promise<Float32Array> {
  const mic = await openMicrophone();
  const frames: Float32Array[] = [];
  const threshold = 0.03 - sensitivity * 0.022;
  return new Promise((resolve) => {
    let spoke = false;
    let quiet = 0;
    let total = 0;
    mic.onFrame((frame) => {
      const seconds = frame.length / SAMPLE_RATE;
      frames.push(frame);
      total += seconds;
      const loud = loudness(frame) > threshold;
      spoke ||= loud;
      quiet = loud ? 0 : quiet + seconds;
      if ((spoke && quiet > 0.7) || total >= max_s) {
        mic.stop();
        resolve(concat(frames));
      }
    });
  });
}
