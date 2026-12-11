import { test } from "node:test";
import assert from "node:assert/strict";
import en from "../../../i18n/en.json";
import pt from "../../../i18n/pt-BR.json";
import { Assistant, WAIT_CUE_MS, isEcho, isRepeat, words, type AskOptions, type AssistantDeps, type Config } from "./assistant";
import type { Phase } from "./channel";
import { isHallucination, type Command } from "./listener";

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
  brief: true,
  instructions: "",
  follow_up_s: 8,
  microturn_enabled: false,
  microturn_tick_s: 0.6,
  microturn_listen_threshold: 0.3,
  microturn_max_words: 3,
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
    t: (key) => en[key as keyof typeof en] ?? key,
    panelLocale: () => "en",
    openMic: async () => ({ onFrame: (handler) => (frames = handler), stop: () => (frames = null) }),
    toolSteps: true,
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

test("bare wakes greet without repeats, and the wake recording rejects the greeting's echo", async () => {
  let transcript = "";
  const asked: string[] = [];
  const { assistant, mic, spoken } = harness({
    transcribe: async () => ({ text: transcript, language: "pt", duration: 1 }),
    ask: async (text) => {
      asked.push(text);
      return { text: "Claro.", model: "", session: "" };
    },
  });
  assistant.configure({ ...config, follow_up_s: 0, silence_ms: 300 });
  assistant.setActive(true);
  await settle();
  const talk = async (text: string) => {
    transcript = text;
    for (let i = 0; i < 5; i += 1) mic()?.(new Float32Array(4096).fill(0.5));
    await settle();
  };
  const quiet = async () => {
    for (let i = 0; i < 6; i += 1) mic()?.(new Float32Array(4096));
    await settle();
  };
  try {
    for (let i = 0; i < 6; i += 1) {
      await talk("Jarvis");
      const greeting = spoken[i];
      assert.ok(greeting, "greets before the command is transcribed");
      // On the last wake, a real command follows instead of the echo.
      await talk(i === 5 ? "Que horas são?" : greeting);
      await quiet();
    }
    assert.equal(new Set(spoken.slice(0, 4)).size, 4);
    assert.notEqual(spoken[3], spoken[4]);
    assert.deepEqual(asked, ["Que horas são?"]);
    await talk("Jarvis, acenda a luz");
    await quiet();
    assert.deepEqual(asked, ["Que horas são?", "acenda a luz"]);
    assert.deepEqual(spoken.slice(6), ["Claro.", "Claro."], "inline command gets an answer but no greeting");
    assistant.configure({ ...config, speak: false, follow_up_s: 0, silence_ms: 300 });
    await talk("Jarvis");
    await quiet();
    assert.equal(spoken.length, 8, "a bare wake stays silent when muted");
  } finally {
    assistant.dispose();
  }
});

test("saying only the wake word again during a follow-up also gets a greeting", async () => {
  const { assistant, mic, spoken } = harness({
    transcribe: async () => ({ text: "Jarvis", language: "pt", duration: 1 }),
  });
  assistant.configure({ ...config, silence_ms: 300 });
  assistant.setActive(true);
  try {
    await settle();
    await assistant.handle(command);
    await settle();
    for (let i = 0; i < 8; i += 1) mic()?.(new Float32Array(2048).fill(0.5));
    for (let i = 0; i < 6; i += 1) mic()?.(new Float32Array(2048));
    await settle();
    assert.equal(spoken.length, 2);
    assert.ok(Object.entries(pt).some(([key, text]) => key.startsWith("say.cue.wake.") && text === spoken[1]));
  } finally {
    assistant.dispose();
  }
});

test("without a Jarvis language, speech, recognition and Chat follow the current panel locale", async () => {
  let panelLocale = "pt-BR";
  const transcribed: string[] = [];
  const prompts: string[] = [];
  const { assistant, mic, spoken } = harness({
    panelLocale: () => panelLocale,
    transcribe: async (_blob, _model, language) => {
      transcribed.push(language);
      return { text: "Jarvis", language, duration: 1 };
    },
    ask: async (_text, options) => {
      prompts.push(options.system ?? "");
      return { text: "", model: "", session: "" };
    },
  });
  assistant.configure({ ...config, language: "", follow_up_s: 0 });
  assistant.setActive(true);
  try {
    await settle();
    for (let i = 0; i < 5; i += 1) mic()?.(new Float32Array(4096).fill(0.5));
    await settle();
    assert.ok(Object.entries(pt).some(([key, phrase]) => key.startsWith("say.cue.wake.") && phrase === spoken[0]));
    assert.equal(transcribed[0], "pt");
    assert.equal(assistant.speechLocale, "pt-BR");
    await assistant.handle(command);
    assert.match(prompts[0], /Responda em pt-BR/);
    panelLocale = "en";
    assistant.cancel();
    for (let i = 0; i < 5; i += 1) mic()?.(new Float32Array(4096).fill(0.5));
    await settle();
    assert.ok(Object.entries(en).some(([key, phrase]) => key.startsWith("say.cue.wake.") && phrase === spoken[1]));
    assert.equal(transcribed.at(-1), "en");
    assert.equal(assistant.speechLocale, "en");
    await assistant.handle(command);
    assert.match(prompts[1], /Reply in en[, ]/);
  } finally {
    assistant.dispose();
  }
});

test("a pending command gets one waiting cue, which gives way to a streamed reply", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resolve!: (answer: { text: string; model: string; session: string }) => void;
  let options!: AskOptions;
  const spoken: string[] = [];
  let stopped = 0;
  const { assistant } = harness({
    ask: (_text, opts) => {
      options = opts;
      return new Promise((done) => (resolve = done));
    },
    speak: (text) => {
      spoken.push(text);
      if (text === "São três horas.") return { done: Promise.resolve(), stop: () => {} };
      let end!: () => void;
      const done = new Promise<void>((finish) => (end = finish));
      return { done, stop: () => { stopped += 1; end(); } };
    },
  });
  assistant.configure(config);
  try {
    const handling = assistant.handle(command);
    t.mock.timers.tick(WAIT_CUE_MS - 1);
    assert.deepEqual(spoken, []);
    t.mock.timers.tick(1);
    assert.ok(Object.entries(pt).some(([key, text]) => key.startsWith("say.cue.wait.") && text === spoken[0]));
    t.mock.timers.tick(3 * WAIT_CUE_MS);
    assert.equal(spoken.length, 1);
    const text = "[voice]São três horas.[/voice]";
    options.onProgress?.(text);
    assert.equal(stopped, 1);
    await Promise.resolve();
    assert.equal(spoken[1], "São três horas.");
    resolve({ text, model: "", session: "" });
    await handling;
  } finally {
    assistant.dispose();
  }
});

test("a streamed answer or cancellation before the delay suppresses the waiting cue", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reply!: AskOptions;
  let release!: (answer: { text: string; model: string; session: string }) => void;
  const { assistant, spoken } = harness({
    ask: (_text, options) => {
      reply = options;
      return new Promise((resolve) => (release = resolve));
    },
  });
  assistant.configure(config);
  try {
    const first = assistant.handle(command);
    const text = "[voice]São três horas.[/voice]";
    reply.onProgress?.(text);
    await Promise.resolve();
    t.mock.timers.tick(WAIT_CUE_MS);
    assert.deepEqual(spoken, ["São três horas."]);
    release({ text, model: "", session: "" });
    await first;
    const second = assistant.handle(command);
    assistant.cancel();
    t.mock.timers.tick(WAIT_CUE_MS);
    release({ text: "tarde demais", model: "", session: "" });
    await second;
    assert.deepEqual(spoken, ["São três horas."]);
  } finally {
    assistant.dispose();
  }
});

test("the wake word starts micro-turns without sending any tick to the POM Chat", async () => {
  const turns: Array<{ messages: Array<{ role: string; content: string }>; listen_threshold: number }> = [];
  const asked: string[] = [];
  let transcriptions = 0;
  const { assistant, mic } = harness({
    transcribe: async () => {
      transcriptions += 1;
      return { text: transcriptions === 1 ? "Jarvis, hello there" : "hello there", language: "en", duration: 1 };
    },
    ask: async (text) => {
      asked.push(text);
      return { text: "not used", model: "", session: "" };
    },
    microturnCall: async (request) => {
      turns.push(request);
      return { text: "<listen>", listen: true };
    },
  });
  assistant.configure({
    ...config,
    microturn_enabled: true,
    microturn_tick_s: 0.2,
  });
  assistant.setActive(true);
  await settle();
  for (let i = 0; i < 5; i += 1) mic()?.(new Float32Array(4096).fill(0.5));
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.equal(asked.length, 0);
  assert.equal(turns.length, 1);
  assert.match(turns[0].messages[0].content, /Responda em pt-BR/);
  assert.match(turns[0].messages[1].content, /hello there/);
  assert.equal(turns[0].listen_threshold, 0.3);
  assistant.cancel();
  assistant.dispose();
});

test("micro-turn model errors end the call with a visible and spoken explanation", async () => {
  let transcriptions = 0;
  const { assistant, phases, spoken, mic } = harness({
    transcribe: async () => {
      transcriptions += 1;
      return { text: transcriptions === 1 ? "Jarvis, hello there" : "hello there friend", language: "en", duration: 1 };
    },
    microturnCall: async () => { throw new Error("No model is currently served"); },
  });
  assistant.configure({ ...config, microturn_enabled: true, microturn_tick_s: 0.2 });
  assistant.setActive(true);
  await settle();
  for (let i = 0; i < 5; i += 1) mic()?.(new Float32Array(4096).fill(0.5));
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.ok(phases.some(([phase, detail]) => phase === "error" && detail === pt["say.microturnNoModel"]));
  assert.ok(spoken.includes(pt["say.microturnNoModel"]));
  assistant.cancel();
  assistant.dispose();
});

test("a Chat command thinks, then speaks the reply, asking for a short one", async () => {
  const asked: AskOptions[] = [];
  const { assistant, phases, spoken } = harness({
    ask: async (text, options) => {
      asked.push(options);
      return { text: `resposta a ${text}`, model: "qwen", session: "s" };
    },
  });
  assistant.configure(config);
  assistant.setActive(true);
  await settle();
  await assistant.handle(command);
  await settle();
  assert.ok(phases.some(([p, text]) => p === "thinking" && text === "que horas são"));
  assert.deepEqual(spoken, ["resposta a que horas são"]);
  const language = pt["say.language"].replace("{language}", "pt-BR");
  assert.equal(asked[0].system, `${pt["say.brief"]} ${pt["say.voiceTag"]} ${language}`);
  // an older POM tells no tool call: the model announces them itself
  const older = harness({ toolSteps: false });
  assert.equal(older.assistant.instruction(config), `${pt["say.brief"]} ${pt["say.voiceTagSteps"]} ${language}`);
  assistant.configure({ ...config, instructions: "Fale como um pirata." });
  await assistant.handle(command);
  await settle();
  const recent = pt["say.recent"].replace("{list}", "(0 s) resposta a que horas são");
  assert.equal(asked[1].system, `Fale como um pirata. ${pt["say.voiceTag"]} ${recent} ${language}`);
  assistant.configure({ ...config, brief: false });
  await assistant.handle(command);
  await settle();
  // the same reply said twice is in its history once (the second was skipped)
  assert.equal(asked[2].system, `${pt["say.voiceTag"]} ${recent} ${language}`);
  assistant.dispose();
});

test("after a reply the conversation stays open, then closes", async () => {
  const { assistant } = harness();
  assistant.configure({ ...config, follow_up_s: 0.02 });
  assistant.setActive(true);
  await settle();
  await assistant.handle(command);
  await settle();
  assert.equal(assistant.inConversation, true);
  assert.equal(assistant.current, "listening");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(assistant.inConversation, false);
  assert.equal(assistant.current, "idle");
  assistant.dispose();
});

test("something said after the window closed opens the conversation again", async () => {
  const { assistant } = harness();
  assistant.configure({ ...config, follow_up_s: 0.02 });
  assistant.setActive(true);
  await settle();
  await assistant.handle(command);
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(assistant.inConversation, false);
  // a late reply (the Chat's answer after a plugin's event) is said
  await assistant.say("as notícias de hoje");
  await settle();
  assert.equal(assistant.inConversation, true);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(assistant.inConversation, false);
  assistant.dispose();
});

test("a new command while it speaks ends the sentence and answers the new one", async () => {
  let finished = 0;
  let end: () => void = () => {};
  const spoken: string[] = [];
  const { assistant } = harness({
    speak: (text) => {
      spoken.push(text);
      const done = new Promise<void>((resolve) => (end = resolve));
      return { done, stop: () => end(), finish: () => ((finished += 1), end()) };
    },
  });
  assistant.configure(config);
  await assistant.handle(command);
  await settle();
  assert.equal(assistant.current, "speaking");
  await assistant.handle({ ...command, text: "e amanhã", wake_word: "" });
  await settle();
  assert.equal(finished, 1);
  assert.deepEqual(spoken, ["resposta a que horas são", "resposta a e amanhã"]);
  end();
  assistant.dispose();
});

test("its own voice transcribed after it stopped speaking is still not a command", async () => {
  const heard = ["que horas são", "resposta a que horas são"];
  const asked: string[] = [];
  let release: () => void = () => {};
  const { assistant, mic } = harness({
    // the echo's transcription ends well after the speech did
    transcribe: async () => {
      const text = heard.shift() ?? "";
      if (text.startsWith("resposta")) await new Promise<void>((resolve) => (release = resolve));
      return { text, language: "pt", duration: 1 };
    },
    ask: async (text) => {
      asked.push(text);
      return { text: `resposta a ${text}`, model: "qwen", session: "s" };
    },
  });
  assistant.configure({ ...config, silence_ms: 300 });
  assistant.setActive(true);
  await settle();
  await assistant.handle({ ...command, text: "primeiro" });
  await settle();
  const say = async () => {
    for (let i = 0; i < 8; i += 1) mic()?.(new Float32Array(2048).fill(0.5));
    for (let i = 0; i < 6; i += 1) mic()?.(new Float32Array(2048));
    await settle();
  };
  await say(); // the person: "que horas são"
  await say(); // its own reply, heard back
  await new Promise((resolve) => setTimeout(resolve, 700)); // past the echo tail
  release();
  await settle();
  assert.deepEqual(asked, ["primeiro", "que horas são"]);
  assistant.dispose();
});

test("its own voice coming back is not a command", () => {
  assert.deepEqual(words("Olá, são três horas!"), ["ola", "sao", "tres", "horas"]);
  assert.equal(isEcho("são três horas", ["Olá, são três horas da tarde."]), true);
  assert.equal(isEcho("e amanhã vai chover", ["Olá, são três horas da tarde."]), false);
  assert.equal(isEcho("horas", ["São três horas."]), true);
  assert.equal(isEcho("qualquer coisa", []), false);
});

test("only the [voice] part of a reply is said", async () => {
  const { assistant, spoken } = harness({
    ask: async () => ({ text: "Achei o pom-plugin-logs e as mudanças de 27/11.\n\n[voice] Achei o projeto de logs. [/voice]", model: "qwen", session: "s" }),
  });
  assistant.configure(config);
  await assistant.handle(command);
  await settle();
  assert.deepEqual(spoken, ["Achei o projeto de logs."]);
  assistant.dispose();
});

test("a Harness command says which agent started", async () => {
  const { assistant, spoken } = harness({
    deliver: async () => ({ state: "sent", result: '{"id":"pi-3","status":"working"}' }),
  });
  assistant.configure({ ...config, target: { ...config.target, kind: "harness" } });
  await assistant.handle(command);
  assert.deepEqual(spoken, [pt["say.agentStarted"].replace("{agent}", "pi-3")]);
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

test("speaking is skipped when answers aloud are off, the text still shows", async () => {
  const { assistant, phases, spoken } = harness();
  assistant.configure({ ...config, speak: false });
  await assistant.handle(command);
  assert.deepEqual(spoken, []);
  assert.deepEqual(phases.at(-1), ["speaking", "resposta a que horas são"]);
  assistant.dispose();
});

test("in a conversation, speech without the wake word is the next command; its own echo is not", async () => {
  const heard = ["e amanhã", "resposta a e amanhã"];
  const asked: string[] = [];
  let end: () => void = () => {};
  const { assistant, mic } = harness({
    transcribe: async () => ({ text: heard.shift() ?? "", language: "pt", duration: 1 }),
    ask: async (text) => {
      asked.push(text);
      return { text: `resposta a ${text}`, model: "qwen", session: "s" };
    },
    speak: () => ({ done: new Promise<void>((resolve) => (end = resolve)), stop: () => end(), finish: () => end() }),
  });
  assistant.configure({ ...config, silence_ms: 300 });
  assistant.setActive(true);
  await settle();
  await assistant.handle(command);
  end();
  await settle();
  assert.equal(assistant.inConversation, true);
  const say = async () => {
    for (let i = 0; i < 8; i += 1) mic()?.(new Float32Array(2048).fill(0.5));
    for (let i = 0; i < 6; i += 1) mic()?.(new Float32Array(2048));
    await settle();
  };
  await say();
  assert.deepEqual(asked, ["que horas são", "e amanhã"]);
  // it is speaking the second reply; the microphone hears it back
  assert.equal(assistant.current, "speaking");
  await say();
  assert.deepEqual(asked, ["que horas são", "e amanhã"]);
  end();
  assistant.dispose();
});

test("in a conversation, a short noise is not transcribed and Whisper's made-up 'Tchau.' is no command", async () => {
  let transcribed = 0;
  const asked: string[] = [];
  const { assistant, mic } = harness({
    transcribe: async () => {
      transcribed += 1;
      return { text: "Tchau.", language: "pt", duration: 1 };
    },
    ask: async (text) => {
      asked.push(text);
      return { text: "ok", model: "qwen", session: "s" };
    },
  });
  assistant.configure({ ...config, silence_ms: 300 });
  assistant.setActive(true);
  await settle();
  await assistant.handle({ ...command, text: "primeiro" });
  await settle();
  // one loud frame: a knock
  mic()?.(new Float32Array(2048).fill(0.5));
  for (let i = 0; i < 6; i += 1) mic()?.(new Float32Array(2048));
  await settle();
  assert.equal(transcribed, 0);
  // real speech that Whisper writes as "Tchau."
  for (let i = 0; i < 8; i += 1) mic()?.(new Float32Array(2048).fill(0.5));
  for (let i = 0; i < 6; i += 1) mic()?.(new Float32Array(2048));
  await settle();
  // the command was transcribed (the wake word check may transcribe its window too)
  assert.ok(transcribed >= 1);
  assert.deepEqual(asked, ["primeiro"]);
  assert.equal(isHallucination("Tchau!"), true);
  assert.equal(isHallucination("Obrigado."), true);
  assert.equal(isHallucination("tchau, desliga o agente"), false);
  assistant.dispose();
});

test("each step it announces while the Chat works is said at once, then the rest of the answer", async () => {
  const spoken: string[] = [];
  let step: (text: string) => void = () => {};
  let finish: (value: { text: string; model: string; session: string }) => void = () => {};
  const { assistant } = harness({
    ask: (_text, options) =>
      new Promise((resolve) => {
        step = options.onProgress ?? (() => {});
        finish = resolve;
      }),
    speak: (text) => {
      spoken.push(text);
      return { done: Promise.resolve(), stop: () => {} };
    },
  });
  assistant.configure(config);
  const handling = assistant.handle(command);
  await settle();
  step("[voice] Abrindo o Har");
  await settle();
  assert.deepEqual(spoken, []); // half a sentence is not said
  step("[voice] Abrindo o Harness. Um");
  await settle();
  assert.deepEqual(spoken, ["Abrindo o Harness."]); // said before the part closes
  step("[voice] Abrindo o Harness. [/voice]\n\n[voice] Pedindo ao pi-1"); // not finished yet
  await settle();
  assert.deepEqual(spoken, ["Abrindo o Harness."]);
  step("[voice] Abrindo o Harness. [/voice]\n\n[voice] Pedindo ao pi-1. [/voice]");
  await settle();
  finish({ text: "[voice] Abrindo o Harness. [/voice]\n\n[voice] Pedindo ao pi-1. [/voice]\n\nFeito.\n[voice] O pi-1 está verificando. [/voice]", model: "", session: "" });
  await handling;
  await settle();
  assert.deepEqual(spoken, ["Abrindo o Harness.", "Pedindo ao pi-1.", "O pi-1 está verificando."]);
  assistant.dispose();
});

test("it does not say again what it said a moment ago, and tells the model what it said", async () => {
  const spoken: string[] = [];
  const asked: AskOptions[] = [];
  const replies = [
    "[voice] Vou dar mais um tempo para o agente. [/voice]",
    "[voice] Vou dar mais um tempinho para o agente. O pi-1 terminou. [/voice]",
    "Nada novo.\n[voice][/voice]",
  ];
  const { assistant } = harness({
    ask: async (_text, options) => {
      asked.push(options);
      return { text: replies.shift() ?? "", model: "", session: "" };
    },
    speak: (text) => {
      spoken.push(text);
      return { done: Promise.resolve(), stop: () => {} };
    },
  });
  assistant.configure(config);
  for (const text of ["um", "dois", "tres"]) {
    await assistant.handle({ ...command, text });
    await settle();
  }
  assert.deepEqual(spoken, ["Vou dar mais um tempo para o agente.", "O pi-1 terminou."]);
  assert.match(asked[1].system ?? "", /Você já disse .*Vou dar mais um tempo para o agente\./);
  assert.equal(isRepeat("Pronto.", ["Pronto."]), false);
  assert.equal(isRepeat("Abrindo o Harness agora.", ["Vou dar mais um tempo para o agente."]), false);
  assistant.dispose();
});

test("routines named together send what was said once, each request for the Chat's chip", async () => {
  const asked: Array<[string, string | undefined]> = [];
  const { assistant } = harness({
    ask: async (text, options) => {
      asked.push([text, options.said]);
      return { text: "ok", model: "qwen", session: "s" };
    },
  });
  const step = (text: string) => ({ target: config.target, text });
  const routines = [
    { id: "n", name: "Notícias", enabled: true, phrases: ["notícias"], reply: "", steps: [step("peça as notícias")] },
    { id: "w", name: "Tempo", enabled: true, phrases: ["previsão do tempo"], reply: "", steps: [step("peça a previsão")] },
  ];
  assistant.configure({ ...config, routines });
  assistant.setActive(true);
  await settle();
  await assistant.handle({ ...command, text: "me traga as notícias e a previsão do tempo" });
  await settle();
  assert.deepEqual(asked, [
    ["peça as notícias", "me traga as notícias e a previsão do tempo"],
    ["peça a previsão", ""],
  ]);
  assistant.dispose();
});

test("a click listens without the wake word, and cuts a reply short", async () => {
  let transcript = "";
  const asked: string[] = [];
  let stopped = 0;
  let finish: () => void = () => {};
  const { assistant, mic, spoken } = harness({
    transcribe: async () => ({ text: transcript, language: "pt", duration: 1 }),
    ask: async (text) => {
      asked.push(text);
      return { text: "Uma resposta longa.", model: "", session: "" };
    },
    speak: (text) => {
      spoken.push(text);
      return { done: new Promise<void>((resolve) => (finish = resolve)), stop: () => ((stopped += 1), finish()) };
    },
  });
  const talk = async (text: string) => {
    transcript = text;
    for (let i = 0; i < 5; i += 1) mic()?.(new Float32Array(4096).fill(0.5));
    await settle();
  };
  const quiet = async () => {
    for (let i = 0; i < 6; i += 1) mic()?.(new Float32Array(4096));
    await settle();
  };
  try {
    assert.equal(assistant.listenNow(), false, "no microphone yet");
    assistant.configure({ ...config, follow_up_s: 0, silence_ms: 300 });
    assistant.setActive(true);
    await settle();
    assert.equal(assistant.listenNow(), true);
    assert.equal(assistant.current, "listening");
    await talk("que horas são");
    await quiet();
    assert.deepEqual(asked, ["que horas são"], "no wake word needed after the click");
    assert.deepEqual(spoken, ["Uma resposta longa."], "no greeting after a click");
    assert.equal(assistant.current, "speaking");
    // a click while it speaks stops the voice and listens
    assert.equal(assistant.listenNow(), true);
    assert.equal(stopped, 1);
    assert.equal(assistant.current, "listening");
    await talk("e amanhã");
    await quiet();
    assert.deepEqual(asked, ["que horas são", "e amanhã"]);
  } finally {
    finish();
    assistant.dispose();
  }
});

test("a sentence said during the duplex call is a command: it reaches the Chat after a pause", async () => {
  const asked: string[] = [];
  let transcriptions = 0;
  const { assistant, mic, spoken } = harness({
    transcribe: async () => {
      transcriptions += 1;
      return { text: transcriptions === 1 ? "Jarvis, veja as últimas notícias" : "", language: "pt", duration: 1 };
    },
    ask: async (text) => {
      asked.push(text);
      return { text: "Aqui estão as notícias.", model: "", session: "" };
    },
    microturnCall: async () => ({ text: "<listen>", listen: true }),
  });
  assistant.configure({ ...config, microturn_enabled: true, microturn_tick_s: 0.2, silence_ms: 400 });
  assistant.setActive(true);
  await settle();
  try {
    for (let i = 0; i < 5; i += 1) mic()?.(new Float32Array(4096).fill(0.5));
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.deepEqual(asked, ["veja as últimas notícias"]);
    assert.ok(spoken.includes("Aqui estão as notícias."), "the Chat's answer is said");
  } finally {
    assistant.cancel();
    assistant.dispose();
  }
});
