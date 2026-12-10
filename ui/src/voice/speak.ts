/**
 * The assistant's voice: a voice of the network (`pom-plugin-tts`, Kokoro or
 * Piper, through the host's `speech.speak`, SDK 13) when the chosen voice is
 * one (`kokoro:..`, `piper:..`), else the browser's own speech
 * (`speechSynthesis`): the voices of the system, chosen by name, the
 * language of the reply otherwise. Text is spoken sentence by sentence
 * (Chrome stops a long utterance after about 15 seconds; the network speaks
 * the next part while this one plays), and the waves follow its loudness.
 */

export type SpeakOptions = {
  /** `SpeechSynthesisVoice.voiceURI`; empty picks one for `lang`. */
  voice: string;
  rate: number;
  lang: string;
  /** Loudness of the voice, 0..1, as it speaks (word pulses). */
  onLevel?: (level: number) => void;
};

/**
 * What of a reply is meant to be said: the parts inside `[voice]...[/voice]`
 * (the Chat shows the whole answer, the voice says its spoken version), or
 * the whole reply when it has none. An unclosed tag runs to the end.
 */
// Models misspell the tags now and then (`[/voice>`, `</voice>`, `<voice>`): any of those counts.
const OPEN = String.raw`(?:\[\s*voice\s*[\]>]|<\s*voice\s*>)`;
const CLOSE = String.raw`(?:\[\s*\/\s*voice\s*[\]>]|<\s*\/\s*voice\s*>)`;
const OPEN_ONLY = new RegExp(OPEN, "i");
const ANY_TAG = new RegExp(`${OPEN}|${CLOSE}`, "gi");
const voiceRe = (closedOnly: boolean) =>
  new RegExp(`${OPEN}([\\s\\S]*?)(${CLOSE}${closedOnly ? "" : "|$"})`, "gi");

const CLOSE_ONLY = new RegExp(CLOSE, "i");

/** A reply that closes a spoken part it never opened opens it at the start. */
function opened(reply: string): string {
  return !OPEN_ONLY.test(reply) && CLOSE_ONLY.test(reply) ? `[voice]${reply}` : reply;
}

/** Whether a reply marks a spoken part. */
export function hasVoice(reply: string): boolean {
  return OPEN_ONLY.test(reply) || CLOSE_ONLY.test(reply);
}

export function voiceBlocks(reply: string, closedOnly = false): string[] {
  return [...opened(reply).matchAll(voiceRe(closedOnly))].map((match) => match[1].trim()).filter(Boolean);
}

/**
 * The spoken text of a reply still being written: every `[voice]` part so
 * far, joined, the open one cut after its last finished sentence (a `.`, `!`,
 * `?` or `…` followed by a space or a line break), so a word or a tag half
 * written is never said. `final` keeps everything (the reply is complete).
 * It only grows while the reply grows, so what was said is a prefix of it.
 */
export function voiceSoFar(reply: string, final = false): string {
  const parts: string[] = [];
  for (const match of opened(reply).matchAll(voiceRe(false))) {
    let part = match[1];
    if (!match[2] && !final) {
      const ends = [...part.matchAll(/[.!?…]+["')\]]*(?=\s|[[<])/g)];
      const last = ends.at(-1);
      part = last ? part.slice(0, last.index! + last[0].length) : "";
    }
    part = part.replace(/\s+/g, " ").trim();
    if (part) parts.push(part);
  }
  return parts.join(" ");
}

/** All of `voiceBlocks` joined, or the whole reply without tags when it marks none. */
export function voicePart(reply: string): string {
  const parts = [...opened(reply).matchAll(voiceRe(false))]
    .map((match) => match[1].trim())
    .filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : reply.replace(ANY_TAG, "").trim();
}

/** Reply text as it should be heard: no Markdown marks, no code, no links' addresses. */
export function spokenText(markdown: string, codeWord = "code"): string {
  return markdown
    .replace(/<think>[\s\S]*?<\/think>/g, " ")
    .replace(/```[\s\S]*?```/g, ` ${codeWord}. `)
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_~|]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Sentences short enough for one utterance each. */
export function sentences(text: string, max = 220): string[] {
  const parts = text.match(/[^.!?;:]+[.!?;:]*\s*/g) ?? [text];
  const out: string[] = [];
  for (const part of parts.map((p) => p.trim()).filter(Boolean)) {
    if (part.length <= max) {
      out.push(part);
      continue;
    }
    let rest = part;
    while (rest.length > max) {
      const cut = rest.lastIndexOf(" ", max);
      const at = cut > max / 2 ? cut : max;
      out.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    if (rest) out.push(rest);
  }
  return out;
}

export function browserVoices(): SpeechSynthesisVoice[] {
  return typeof speechSynthesis === "undefined" ? [] : speechSynthesis.getVoices();
}

/** The voice to speak with: the one chosen, else the first of the language, else the system's default. */
export function pickVoice(voices: SpeechSynthesisVoice[], chosen: string, lang: string): SpeechSynthesisVoice | null {
  const exact = voices.find((v) => v.voiceURI === chosen);
  if (exact) return exact;
  const base = lang.toLowerCase().split("-")[0];
  const local = voices.filter((v) => v.lang.toLowerCase().startsWith(base));
  return local.find((v) => v.lang.toLowerCase() === lang.toLowerCase()) ?? local[0] ?? null;
}

/**
 * A speech in progress: `done` resolves when it ends or is stopped. `stop`
 * cuts it now; `finish` lets the sentence being said end, then drops the
 * rest (a new command arrived while it spoke).
 */
export type Speech = { done: Promise<void>; stop: () => void; finish?: () => void };

export function speak(text: string, options: SpeakOptions): Speech {
  if (typeof speechSynthesis === "undefined" || !text.trim()) {
    return { done: Promise.resolve(), stop: () => {} };
  }
  let stopped = false;
  let pulse = 0;
  let frame = 0;
  const decay = () => {
    pulse *= 0.86;
    options.onLevel?.(pulse);
    if (!stopped) frame = requestAnimationFrame(decay);
  };
  frame = requestAnimationFrame(decay);
  const voice = pickVoice(browserVoices(), options.voice, options.lang);
  const queue = sentences(text);
  speechSynthesis.cancel();
  const done = new Promise<void>((resolve) => {
    const next = () => {
      const sentence = queue.shift();
      if (stopped || sentence === undefined) {
        stopped = true;
        cancelAnimationFrame(frame);
        options.onLevel?.(0);
        resolve();
        return;
      }
      const utterance = new SpeechSynthesisUtterance(sentence);
      if (voice) utterance.voice = voice;
      utterance.lang = voice?.lang ?? options.lang;
      utterance.rate = options.rate;
      utterance.onstart = () => (pulse = 0.7);
      utterance.onboundary = () => (pulse = 0.55 + Math.random() * 0.45);
      utterance.onend = next;
      utterance.onerror = next;
      speechSynthesis.speak(utterance);
    };
    next();
  });
  return {
    done,
    stop: () => {
      stopped = true;
      queue.length = 0;
      speechSynthesis.cancel();
    },
    finish: () => {
      queue.length = 0;
    },
  };
}

/** Whether `voice` names a voice of the network rather than of the browser. */
export function isNetworkVoice(voice: string): boolean {
  return /^(kokoro|piper):/.test(voice);
}

/** Text to WAV through the network (the host's `speech.speak`). */
export type Synthesize = (text: string, options: { voice: string; speed: number; signal: AbortSignal }) => Promise<Blob>;

/** Plays one WAV; `done` resolves when it ends, fails or is stopped. */
export type Play = (wav: Blob, onLevel: (level: number) => void) => Speech;

/** Sentences joined into parts of up to `max` characters, the first one short so the voice starts soon. */
export function parts(text: string, max = 400, first = 160): string[] {
  const out: string[] = [];
  let current = "";
  for (const sentence of sentences(text, first)) {
    const limit = out.length === 0 ? first : max;
    if (current && current.length + 1 + sentence.length > limit) {
      out.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) out.push(current);
  return out;
}

/**
 * The page's one audio context. A context made before the person touched the
 * page starts suspended, and an `<audio>` routed through a suspended context
 * plays in silence: the first click or key anywhere resumes it.
 */
let sharedContext: AudioContext | null = null;

function audioContext(): AudioContext | null {
  if (sharedContext) return sharedContext;
  if (typeof AudioContext === "undefined") return null;
  try {
    sharedContext = new AudioContext();
  } catch {
    return null;
  }
  const unlock = () => {
    void sharedContext?.resume().catch(() => {});
    if (sharedContext?.state === "running") {
      window.removeEventListener("pointerdown", unlock, true);
      window.removeEventListener("keydown", unlock, true);
    }
  };
  window.addEventListener("pointerdown", unlock, true);
  window.addEventListener("keydown", unlock, true);
  return sharedContext;
}

/** Makes the page's audio context early, so the first click or key already unlocks it. */
export function prepareAudio() {
  audioContext();
}

/**
 * Plays a WAV through an `<audio>`. The loudness is read by an analyser only
 * while the page's audio context runs; a suspended one would silence the
 * voice, so then the `<audio>` plays on its own and the level is guessed.
 */
export function playWav(wav: Blob, onLevel: (level: number) => void): Speech {
  const url = URL.createObjectURL(wav);
  const audio = new Audio(url);
  let stopped = false;
  let frame = 0;
  let analyser: AnalyserNode | null = null;
  const context = audioContext();
  if (context?.state === "suspended") void context.resume().catch(() => {});
  if (context?.state === "running") {
    try {
      analyser = context.createAnalyser();
      analyser.fftSize = 512;
      context.createMediaElementSource(audio).connect(analyser);
      analyser.connect(context.destination);
    } catch {
      analyser = null;
    }
  }
  const samples = new Uint8Array(analyser?.fftSize ?? 0);
  const meter = () => {
    if (analyser) {
      analyser.getByteTimeDomainData(samples);
      let peak = 0;
      for (const v of samples) peak = Math.max(peak, Math.abs(v - 128) / 128);
      onLevel(Math.min(1, peak * 1.6));
    } else {
      onLevel(audio.paused ? 0 : 0.45 + Math.random() * 0.4);
    }
    if (!stopped) frame = requestAnimationFrame(meter);
  };
  const done = new Promise<void>((resolve) => {
    const finish = () => {
      stopped = true;
      cancelAnimationFrame(frame);
      onLevel(0);
      URL.revokeObjectURL(url);
      analyser?.disconnect();
      resolve();
    };
    audio.onended = finish;
    audio.onerror = finish;
    audio.onpause = () => {
      if (stopped || audio.ended) finish();
    };
    audio.play().then(
      () => (frame = requestAnimationFrame(meter)),
      (error: unknown) => {
        // the browser refuses sound until the person touches the page
        console.warn("jarvis: the browser did not let the voice play; click the page once to allow it", error);
        finish();
      },
    );
  });
  return {
    done,
    stop: () => {
      stopped = true;
      audio.pause();
    },
  };
}

/**
 * Speaks with a voice of the network: part by part, the next part asked
 * while this one plays. When the network fails before a word was heard the
 * browser's voice says it all instead; a later failure ends the speech.
 */
export function networkSpeak(
  text: string,
  options: SpeakOptions & { synthesize: Synthesize; play?: Play; fallback?: (text: string) => Speech },
): Speech {
  const queue = parts(text);
  if (queue.length === 0) return { done: Promise.resolve(), stop: () => {} };
  const abort = new AbortController();
  const play = options.play ?? playWav;
  const onLevel = options.onLevel ?? (() => {});
  let current: Speech | null = null;
  let stopped = false;
  let finishing = false;
  const ask = (part: string) =>
    options.synthesize(part, { voice: options.voice, speed: options.rate, signal: abort.signal });
  const done = (async () => {
    let next: Promise<Blob> | null = ask(queue[0]);
    for (let at = 0; at < queue.length && next && !stopped; at += 1) {
      let wav: Blob;
      try {
        wav = await next;
      } catch {
        if (at === 0 && !stopped && options.fallback) {
          current = options.fallback(queue.join(" "));
          await current.done;
        }
        return;
      }
      next = at + 1 < queue.length && !finishing ? ask(queue[at + 1]) : null;
      next?.catch(() => {});
      if (stopped) return;
      current = play(wav, onLevel);
      await current.done;
      if (finishing) return;
    }
  })();
  return {
    done,
    stop: () => {
      stopped = true;
      abort.abort();
      current?.stop();
    },
    finish: () => {
      finishing = true;
      abort.abort();
      if (!current) {
        // nothing heard yet: there is no sentence to end
        stopped = true;
      }
    },
  };
}

/** Speaks with the chosen voice: the network's when it names one and the host can, else the browser's. */
export function say(text: string, options: SpeakOptions & { synthesize?: Synthesize }): Speech {
  if (options.synthesize && isNetworkVoice(options.voice)) {
    const browser = { ...options, voice: "" };
    return networkSpeak(text, { ...options, synthesize: options.synthesize, fallback: (rest) => speak(rest, browser) });
  }
  return speak(text, options);
}
