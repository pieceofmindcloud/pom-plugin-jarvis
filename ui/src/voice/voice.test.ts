import { test } from "node:test";
import assert from "node:assert/strict";
import { findWakeWord, variantsFrom } from "./wake";
import { pickVoice, sentences, spokenText, voicePart, voiceSoFar } from "./speak";
import { isSilenceMark } from "./listener";

test("the wake word is found in what Whisper wrote, with the start of the command", () => {
  assert.deepEqual(findWakeWord("Jarvis, abre o painel.", ["Jarvis"], [], 0.5), { word: "Jarvis", rest: "abre o painel." });
  assert.equal(findWakeWord("Jarvys, oi", ["Jarvis"], [], 0.5)?.word, "Jarvis");
  assert.equal(findWakeWord("Jarbas, oi", ["Jarvis"], [], 0.5), null);
  assert.equal(findWakeWord("bom dia", ["Jarvis"], [], 0.5), null);
  assert.equal(findWakeWord("charvis oi", ["Jarvis"], ["charvis"], 0)?.word, "Jarvis");
  assert.deepEqual(variantsFrom(["Jarbas.", "Jarvis", "Jarbas"], ["Jarvis"]), ["jarbas"]);
});

test("a reply is spoken without its Markdown, code or links", () => {
  const text = spokenText("## Pronto\n\n**Feito**: veja [o guia](https://x.y).\n\n```sh\nls\n```\n- um\n- dois", "código");
  assert.equal(text, "Pronto Feito: veja o guia. código. um dois");
  assert.equal(spokenText("<think>hmm</think>Oi"), "Oi");
});

test("long text is cut into sentences short enough for one utterance", () => {
  assert.deepEqual(sentences("Olá. Tudo bem? Sim!"), ["Olá.", "Tudo bem?", "Sim!"]);
  const long = sentences(`${"palavra ".repeat(80)}fim.`, 100);
  assert.ok(long.length > 1 && long.every((s) => s.length <= 100));
});

test("the voice is the one chosen, else one of the language", () => {
  const voices = [
    { voiceURI: "a", lang: "en-US" },
    { voiceURI: "b", lang: "pt-PT" },
    { voiceURI: "c", lang: "pt-BR" },
  ] as SpeechSynthesisVoice[];
  assert.equal(pickVoice(voices, "a", "pt-BR")?.voiceURI, "a");
  assert.equal(pickVoice(voices, "", "pt-BR")?.voiceURI, "c");
  assert.equal(pickVoice(voices, "", "pt")?.voiceURI, "b");
  assert.equal(pickVoice(voices, "", "ja"), null);
});

test("Whisper's silence marks are not commands", () => {
  for (const mark of ["[BLANK_AUDIO]", "(silêncio)", "[Música]", " (music) "]) assert.ok(isSilenceMark(mark), mark);
  assert.ok(!isSilenceMark("toque uma música"));
});

import { isNetworkVoice, networkSpeak, parts, type Speech } from "./speak";

test("a network voice is told from a browser voice by its engine", () => {
  assert.equal(isNetworkVoice("kokoro:pf_dora"), true);
  assert.equal(isNetworkVoice("piper:pt_BR-faber-medium"), true);
  assert.equal(isNetworkVoice("urn:moz-tts:speechd:Portuguese"), false);
  assert.equal(isNetworkVoice(""), false);
});

test("text is cut into parts, the first one short", () => {
  const text = "Primeira frase curta. " + "Uma frase mais longa que vem depois. ".repeat(20);
  const list = parts(text, 400, 60);
  assert.ok(list[0].length <= 60);
  assert.ok(list.slice(1).every((p) => p.length <= 400));
  assert.equal(list.join(" ").replace(/\s+/g, " "), text.trim().replace(/\s+/g, " "));
});

const played = (log: string[]) => (wav: Blob): Speech => {
  const done = wav.text().then((t) => void log.push(`play ${t}`));
  return { done, stop: () => log.push("stop") };
};

test("the network speaks every part in order", async () => {
  const log: string[] = [];
  const speech = networkSpeak("Um. Dois.", {
    voice: "kokoro:pf_dora",
    rate: 1,
    lang: "pt-BR",
    synthesize: async (text) => {
      log.push(`ask ${text}`);
      return new Blob([text]);
    },
    play: played(log),
  });
  await speech.done;
  assert.deepEqual(log.filter((l) => l.startsWith("play")), ["play Um. Dois."]);
});

test("a network failure before any word falls back to the browser", async () => {
  const log: string[] = [];
  const speech = networkSpeak("Olá.", {
    voice: "kokoro:pf_dora",
    rate: 1,
    lang: "pt-BR",
    synthesize: async () => {
      throw new Error("no machine offers the voice");
    },
    play: played(log),
    fallback: (text) => {
      log.push(`browser ${text}`);
      return { done: Promise.resolve(), stop: () => {} };
    },
  });
  await speech.done;
  assert.deepEqual(log, ["browser Olá."]);
});

test("stopping aborts the network call", async () => {
  let aborted = false;
  const speech = networkSpeak("Olá.", {
    voice: "piper:x",
    rate: 1,
    lang: "pt-BR",
    synthesize: (_text, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      }),
    play: played([]),
  });
  speech.stop();
  await speech.done;
  assert.equal(aborted, true);
});

test("the spoken part of a reply is what [voice] marks, else the whole reply", () => {
  assert.equal(voicePart("Texto longo.\n[voice] Curto. [/voice]"), "Curto.");
  assert.equal(voicePart("[voice]Um.[/voice] meio [VOICE]Dois.[/VOICE]"), "Um. Dois.");
  assert.equal(voicePart("Antes [voice] sem fechar"), "sem fechar");
  assert.equal(voicePart("Sem marca."), "Sem marca.");
  assert.equal(voicePart("[voice][/voice] resto"), "resto");
});

test("the spoken text so far is its finished sentences, never half a word or a tag", () => {
  assert.equal(voiceSoFar("Texto [voice] Abrindo o Har"), "");
  assert.equal(voiceSoFar("[voice] Abrindo o Harness. Pedi"), "Abrindo o Harness.");
  assert.equal(voiceSoFar("[voice] Um. [/voice] meio [voice] Dois! Tr"), "Um. Dois!");
  assert.equal(voiceSoFar("[voice] Versão 3.5 pronta. [/vo"), "Versão 3.5 pronta.");
  assert.equal(voiceSoFar("[voice] Fim sem ponto", true), "Fim sem ponto");
  assert.equal(voiceSoFar("Sem marca."), "");
});

test("captions Whisper writes for noise are not a command", () => {
  for (const mark of ["[MÚSICA DE FUNDO]", "[BLANK_AUDIO]", " (risos) ", "♪ ♪", "*suspiro*", "[música]."]) {
    assert.equal(isSilenceMark(mark), true, mark);
  }
  assert.equal(isSilenceMark("que horas são?"), false);
  assert.equal(isSilenceMark("[música] que horas são?"), false);
});

import { matchRoutine, stepText, newRoutine } from "./routine";

test("a command that starts with a routine's phrase runs it, with the rest", () => {
  const morning = { ...newRoutine("Bom dia"), phrases: ["bom dia"] };
  const build = { ...newRoutine("build"), phrases: ["verifica o build"] };
  const match = matchRoutine("Bom dia, lembre da reunião", [morning, build]);
  assert.equal(match?.routine.id, morning.id);
  assert.equal(match?.rest, "lembre da reunião");
  assert.equal(matchRoutine("bon dia", [morning])?.routine.id, morning.id);
  assert.equal(matchRoutine("qual o clima", [morning, build]), null);
  assert.equal(matchRoutine("bom dia", [{ ...morning, enabled: false }]), null);
  assert.equal(stepText({ target: morning.steps[0].target, text: "Resumo: {text}" }, "agenda"), "Resumo: agenda");
  assert.equal(stepText({ target: morning.steps[0].target, text: "" }, "agenda"), "agenda");
});

import { findRoutines } from "./routine";
import { joinReplies } from "./assistant";

test("a command that names routines anywhere runs each of them, in the order said", () => {
  const weather = { ...newRoutine("Previsão do tempo"), phrases: ["previsão do tempo"] };
  const news = { ...newRoutine("Notícias"), phrases: ["notícias"] };
  const found = findRoutines("Veja as notícias e a previsão do tempo.", [weather, news]);
  assert.deepEqual(found.map((r) => r.id), [news.id, weather.id]);
  assert.deepEqual(findRoutines("gere uma imagem", [weather, news]), []);
  assert.deepEqual(findRoutines("as notícias", [{ ...news, enabled: false }]), []);
});

test("answers of routines run together keep every spoken part", () => {
  assert.equal(joinReplies(["a", "", "b"]), "a\n\nb");
  assert.equal(joinReplies(["[voice]x[/voice] long", "y"]), "[voice]x[/voice] long\n\n[voice]y[/voice]");
});

import { voiceSoFar as soFar, voicePart as partOf } from "./speak";

test("a misspelled voice tag still marks what is said", () => {
  assert.equal(soFar("[voice]Vou criar a imagem.[/voice> resto"), "Vou criar a imagem.");
  assert.equal(soFar("<voice>Pronto.</voice> resto"), "Pronto.");
  assert.equal(soFar("Vou criar a imagem do shih tzu dormindo.[/voice>\n\nPrompt longo"), "Vou criar a imagem do shih tzu dormindo.");
  assert.equal(partOf("[voice]Oi.[/voice>"), "Oi.");
});

import { StepNarrator, stepKind, STEP_GAP_MS } from "./steps";

test("of many tool calls only a few steps are said", () => {
  assert.equal(stepKind("pom__plugins"), null);
  assert.equal(stepKind("pom__open_plugin"), null);
  assert.equal(stepKind("harness__list_agents"), null);
  assert.equal(stepKind("harness__send_message"), "send");
  assert.equal(stepKind("harness__read_agent"), "read");
  const t = (key: string, values?: Record<string, unknown>) => `${key} ${values?.plugin ?? ""}`.trim();
  const steps = new StepNarrator(t);
  const calls = ["pom__plugins", "pom__open_plugin", "harness__list_agents", "harness__send_message", "harness__read_agent", "harness__read_agent"];
  let now = 0;
  const said = calls.map((name) => steps.heard(name, (now += STEP_GAP_MS))).filter(Boolean);
  assert.deepEqual(said, ["say.step.send harness", "say.step.read harness"]);
  // never more than two a reply, nor two close together
  assert.equal(steps.heard("openmausbot__send", (now += STEP_GAP_MS)), null);
  const quick = new StepNarrator(t);
  assert.ok(quick.heard("harness__send_message", 0));
  assert.equal(quick.heard("harness__read_agent", 1000), null);
});
