import { test } from "node:test";
import assert from "node:assert/strict";
import { Assistant, type AssistantDeps, type Config } from "./assistant";
import type { Phase } from "./channel";
import type { Command } from "./listener";

const config: Config = {
  enabled: true,
  wake_words: ["Jarvis"],
  variants: [],
  model: "whisper-small",
  language: "pt",
  silence_ms: 1200,
  max_seconds: 20,
  sensitivity: 0.5,
  speak: true,
  voice: "",
  rate: 1,
  target: { kind: "chat", code: "", tool: "", argument: "", agent: "pi", chat_model: "" },
};

const command: Command = { text: "que horas são", wake_word: "Jarvis", language: "pt", duration: 1, at: "now" };

function harness(overrides: Partial<AssistantDeps> = {}) {
  const phases: Array<[Phase, string]> = [];
  const spoken: string[] = [];
  let frames: ((frame: Float32Array) => void) | null = null;
  const deps: AssistantDeps = {
    transcribe: async () => ({ text: "", language: "pt", duration: 0 }),
    ask: async (text) => ({ text: `resposta a ${text}`, model: "qwen", session: "s" }),
    deliver: async () => ({ state: "sent" }),
    speak: (text) => {
      spoken.push(text);
      return { done: Promise.resolve(), stop: () => {} };
    },
    onPhase: (phase, _detail, text) => phases.push([phase, text]),
    onLevel: () => {},
    t: (key, values) => (values ? `${key} ${JSON.stringify(values)}` : key),
    openMic: async () => ({ onFrame: (handler) => (frames = handler), stop: () => (frames = null) }),
    ...overrides,
  };
  const assistant = new Assistant(deps);
  return { assistant, phases, spoken, mic: () => frames };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("it opens the microphone only when active and ready, and closes it after", async () => {
  const { assistant, phases, mic } = harness();
  assistant.configure(config);
  await settle();
  assert.equal(mic(), null, "not active yet");
  assistant.setActive(true);
  await settle();
  assert.ok(mic(), "listening");
  assert.equal(assistant.current, "idle");
  assistant.configure({ ...config, enabled: false });
  await settle();
  assert.equal(mic(), null);
  assert.equal(phases.at(-1)?.[0], "off");
  assistant.dispose();
});

test("a Chat command thinks, then speaks the reply", async () => {
  const { assistant, phases, spoken } = harness();
  assistant.configure(config);
  assistant.setActive(true);
  await settle();
  await assistant.handle(command);
  assert.deepEqual(phases.find(([p]) => p === "thinking"), ["thinking", "que horas são"]);
  assert.deepEqual(spoken, ["resposta a que horas são"]);
  assert.equal(assistant.current, "speaking");
  assistant.dispose();
});

test("a Harness command says which agent started", async () => {
  const { assistant, spoken } = harness({
    deliver: async () => ({ state: "sent", result: '{"id":"pi-3","status":"working"}' }),
  });
  assistant.configure({ ...config, target: { ...config.target, kind: "harness" } });
  await assistant.handle(command);
  assert.deepEqual(spoken, ['say.agentStarted {"agent":"pi-3"}']);
  assistant.dispose();
});

test("a failure is shown, not spoken", async () => {
  const { assistant, spoken } = harness({ ask: async () => Promise.reject(new Error("no model")) });
  assistant.configure(config);
  await assistant.handle(command);
  assert.equal(assistant.current, "error");
  assert.deepEqual(spoken, []);
  assistant.dispose();
});

test("cancel drops the answer of the command under way", async () => {
  let release: (value: { text: string; model: string; session: string }) => void = () => {};
  const { assistant, spoken } = harness({
    ask: () => new Promise((resolve) => (release = resolve)),
  });
  assistant.configure(config);
  const handling = assistant.handle(command);
  await settle();
  assistant.cancel();
  release({ text: "tarde demais", model: "qwen", session: "s" });
  await handling;
  assert.deepEqual(spoken, []);
  assistant.dispose();
});

test("frames are ignored while it thinks or speaks", async () => {
  let transcribed = 0;
  const { assistant, mic } = harness({
    transcribe: async () => {
      transcribed += 1;
      return { text: "Jarvis", language: "pt", duration: 1 };
    },
    ask: () => new Promise(() => {}),
  });
  assistant.configure(config);
  assistant.setActive(true);
  await settle();
  void assistant.handle(command);
  const loud = new Float32Array(2048).fill(0.5);
  for (let i = 0; i < 20; i += 1) mic()?.(loud);
  await settle();
  assert.equal(transcribed, 0);
  assistant.dispose();
});

test("speaking is skipped when answers aloud are off, the text still shows", async () => {
  const { assistant, phases, spoken } = harness();
  assistant.configure({ ...config, speak: false });
  await assistant.handle(command);
  assert.deepEqual(spoken, []);
  assert.deepEqual(phases.at(-1), ["speaking", "resposta a que horas são"]);
  assistant.dispose();
});
