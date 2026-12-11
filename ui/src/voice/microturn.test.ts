import { test } from "node:test";
import assert from "node:assert/strict";
import { MicroturnSession, isGoodbye, limitReplyWords, microturnSystemPrompt, NO_VOICE, turnErrorKind, type MicroturnOptions, type TurnRequest } from "./microturn";
import { StreamAgreement } from "./stream";
import type { Transcript } from "../host/runtime";

const transcript = (text: string): Transcript => ({ text, language: "en", duration: 1 });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function sessionHarness(
  overrides: Partial<ConstructorParameters<typeof MicroturnSession>[1]> = {},
  optionOverrides: Partial<MicroturnOptions> = {},
) {
  const requests: TurnRequest[] = [];
  const statuses: string[] = [];
  const transcripts: string[] = [];
  const ends: string[] = [];
  const calls: Array<(value: { text: string; listen?: boolean }) => void> = [];
  const session = new MicroturnSession({
    sttModel: "whisper-small",
    language: "en",
    tickSeconds: 0.6,
    listenThreshold: 0.3,
    maxWords: 3,
    sessionId: "jarvis-test",
    initialText: "hello there",
    maxSilenceSeconds: 30,
    ...optionOverrides,
  }, {
    transcribe: async () => transcript("hello there friend"),
    call: (request) => {
      requests.push(request);
      return new Promise((resolve) => calls.push(resolve));
    },
    speak: () => ({ done: Promise.resolve(), stop: () => {} }),
    setEcho: () => {},
    onStatus: (status) => statuses.push(status),
    onTranscript: (text) => transcripts.push(text),
    onError: (error) => { throw error; },
    onEnd: (reason) => ends.push(reason),
    onLevel: () => {},
    ...overrides,
  });
  return { session, requests, statuses, transcripts, ends, calls };
}

test("stream agreement commits only the shared prefix and de-duplicates a rolling overlap", () => {
  const stream = new StreamAgreement();
  assert.equal(stream.accept("Olá mundo"), "");
  assert.equal(stream.accept("Olá mundo agora"), "Olá mundo");
  assert.equal(stream.accept("mundo agora por favor"), "");
  assert.equal(stream.accept("mundo agora por favor"), "agora por favor");
});

test("stream seed retains post-wake words without committing a single hypothesis", () => {
  const stream = new StreamAgreement();
  stream.seed("good morning");
  assert.equal(stream.accept("good morning Jarvis"), "good morning");
});

test("the prompt is localized, replies are capped, and farewells are recognized", () => {
  assert.match(microturnSystemPrompt("pt-BR", 0.6, 3), /A cada 0.6 segundos/);
  assert.match(microturnSystemPrompt("en", 0.6, 3), /up to 3 new words/);
  assert.match(microturnSystemPrompt("pt-BR", 0.6, 3), /Responda em pt-BR/);
  assert.match(microturnSystemPrompt("en", 0.6, 3), /Reply in en[, ]/);
  assert.equal(limitReplyWords("Absolutely, put it away now.", 3), "Absolutely, put it");
  assert.equal(isGoodbye("Até mais, Jarvis!"), true);
  assert.equal(isGoodbye("Goodbye"), true);
  assert.equal(isGoodbye("good morning"), false);
});

test("each micro-turn request uses append-only history and the model-agnostic turn contract", async () => {
  const { session, requests, calls, transcripts } = sessionHarness();
  session.start();
  session.frame(new Float32Array(4096).fill(0.1), true);
  const tick = session.tick();
  await settle();
  assert.equal(requests.length, 1);
  assert.equal("model" in requests[0], false);
  assert.equal(requests[0].max_tokens, 16);
  assert.equal(requests[0].temperature, 0);
  assert.equal(requests[0].session_id, "jarvis-test");
  assert.equal(requests[0].listen_threshold, 0.3);
  assert.equal(requests[0].listen_prefix, "<");
  assert.deepEqual(requests[0].messages.map((message) => message.role), ["system", "user"]);
  assert.equal(requests[0].messages[1].content, "hello there <no voice>");
  calls.shift()!({ text: "<listen>", listen: true });
  await tick;
  assert.deepEqual(session.history.map((message) => message.role), ["system", "user", "assistant"]);
  assert.equal(session.history.at(-1)?.content, "<listen>");
  assert.ok(transcripts.includes("hello there"));
  session.stop();
});

test("node errors distinguish a missing serving model and unsupported turn routes", () => {
  assert.equal(turnErrorKind("No model is currently served"), "noModel");
  assert.equal(turnErrorKind("The active model's engine does not support turn requests"), "turnUnsupported");
  assert.equal(turnErrorKind("No route found for turn"), "turnUnsupported");
  assert.equal(turnErrorKind("request timed out"), null);
});

test("ticks during a pending turn are accumulated into the next append-only user message", async () => {
  const { session, requests, calls } = sessionHarness({
    transcribe: async () => transcript("hello there friend"),
  });
  session.start();
  const first = session.tick(); // no voice -> first request
  await settle();
  assert.equal(requests.length, 1);
  const next = session.tick(); // no queue of requests; input is held for the next turn
  await next;
  assert.equal(requests.length, 1);
  calls.shift()!({ text: "<listen>", listen: true });
  await first;
  await settle();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].messages.map((message) => message.role), ["system", "user", "assistant", "user"]);
  assert.equal(requests[1].messages.at(-1)?.content, NO_VOICE);
  calls.shift()!({ text: "<listen>", listen: true });
  await settle();
  session.stop();
});

test("a short spoken farewell stabilizes across the rolling tail and ends the call", async () => {
  let transcriptions = 0;
  const { session, calls, ends } = sessionHarness({
    transcribe: async () => {
      transcriptions += 1;
      return transcript("Goodbye");
    },
  }, { initialText: "" });
  session.start();
  session.frame(new Float32Array(4096).fill(0.1), true);
  const first = session.tick();
  await settle();
  assert.equal(transcriptions, 1);
  calls.shift()!({ text: "<listen>", listen: true });
  await first;
  await session.tick(); // quiet slice, but the rolling window stabilizes the short phrase
  assert.equal(transcriptions, 2);
  assert.deepEqual(ends, ["goodbye"]);
});

test("only one transcription runs at once; overlapping ticks are dropped rather than queued", async () => {
  let finishTranscription: (value: Transcript) => void = () => {};
  let transcriptions = 0;
  const { session, requests, calls } = sessionHarness({
    transcribe: () => {
      transcriptions += 1;
      return new Promise((resolve) => { finishTranscription = resolve; });
    },
  });
  session.start();
  session.frame(new Float32Array(4096).fill(0.1), true);
  const first = session.tick();
  await settle();
  await session.tick();
  assert.equal(transcriptions, 1);
  finishTranscription(transcript("hello there friend"));
  await settle();
  assert.equal(requests.length, 1);
  calls.shift()!({ text: "<listen>", listen: true });
  await first;
  await settle();
  session.stop();
});

test("a sentence said during the call goes to the assistant after a pause, and the call keeps quiet while it answers", async () => {
  const utterances: string[] = [];
  let busy = false;
  const requests: TurnRequest[] = [];
  const { session, transcripts } = sessionHarness({
    transcribe: async () => transcript("veja as últimas notícias"),
    call: async (request) => {
      requests.push(request);
      return { text: "<listen>", listen: true };
    },
    onUtterance: (text) => {
      utterances.push(text);
      busy = true;
    },
    busy: () => busy,
  }, { initialText: "", commandSilenceSeconds: 1.2 });
  session.start();
  session.frame(new Float32Array(4096).fill(0.1), true);
  await session.tick(); // first hypothesis: nothing stable yet
  session.frame(new Float32Array(4096).fill(0.1), true);
  await session.tick(); // the same words twice: stable
  assert.deepEqual(utterances, [], "no command while the person may still be talking");
  await session.tick(); // 0.6 s quiet
  assert.deepEqual(utterances, []);
  await session.tick(); // 1.2 s quiet: the sentence ends
  assert.deepEqual(utterances, ["veja as últimas notícias"]);
  assert.ok(transcripts.includes("veja as últimas notícias"));
  assert.ok(!transcripts.includes(NO_VOICE), "the silence marker is never shown");

  const before = requests.length;
  await session.tick();
  await session.tick();
  assert.equal(requests.length, before, "no micro-turn while the command is answered");
  session.stop();
});
