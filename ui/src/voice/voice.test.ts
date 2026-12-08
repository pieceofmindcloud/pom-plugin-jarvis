import { test } from "node:test";
import assert from "node:assert/strict";
import { findWakeWord, variantsFrom } from "./wake";
import { pickVoice, sentences, spokenText } from "./speak";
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
