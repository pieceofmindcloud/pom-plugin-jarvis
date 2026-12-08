/**
 * The assistant's voice. Until `pom-plugin-tts` serves voices to the network
 * this is the browser's own speech (`speechSynthesis`): the voices of the
 * system, chosen by name, the language of the reply otherwise. Text is
 * spoken sentence by sentence (Chrome stops a long utterance after about 15
 * seconds), and every word boundary is a pulse the waves follow.
 */

export type SpeakOptions = {
  /** `SpeechSynthesisVoice.voiceURI`; empty picks one for `lang`. */
  voice: string;
  rate: number;
  lang: string;
  /** Loudness of the voice, 0..1, as it speaks (word pulses). */
  onLevel?: (level: number) => void;
};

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

/** A speech in progress: `done` resolves when it ends or is stopped. */
export type Speech = { done: Promise<void>; stop: () => void };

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
  };
}
