/**
 * The one assistant of a tab, shared by the places Jarvis draws itself: the
 * microphone switch in the top bar (`shell.toolbar`), the small badge beside
 * the dock (`shell.dock`), and, on a POM older than host SDK 14, the overlay
 * (`shell.overlay`). The three slots load this same module, so they share
 * this state: the first one mounted starts the assistant, the last one gone
 * stops it.
 *
 * It listens only in the tab that leads (`voice.leader`), while the settings
 * allow it, the chosen speech-to-text model is served, the person did not
 * pause it (kept in this browser) and no enrollment holds the microphone.
 * Any plugin makes it speak with a `jarvis.say` message; Ctrl+J starts
 * listening without the wake word and Esc stops it (`hotkeys.ts`).
 */
import { useEffect, useSyncExternalStore } from "react";
import {
  assistantSupported,
  audioModels,
  chatAsk,
  chatSend,
  hostVersion,
  llmTurn,
  llmTurnAvailability,
  networkSynthesize,
  onChatReply,
  onPomEvent,
  rpc,
  transcribe,
  voiceLeader,
} from "../host/runtime";
import { Assistant, type Config, type Delivered } from "../voice/assistant";
import { openChannel, type Phase } from "../voice/channel";
import { prepareAudio, say, spokenText } from "../voice/speak";
import type { Command } from "../voice/listener";
import { speechMessage } from "../voice/language";
import { traceJarvis } from "../host/trace";
import { watchShortcuts } from "./hotkeys";

const PAUSED_KEY = "pom-jarvis.paused";
/** How often a delivery's outcome is asked, and for how long at most. */
const POLL_MS = 700;
const POLL_LIMIT_MS = 20_000;
/** The settings are read again now and then: another machine's change, a model that came up. */
const REFRESH_MS = 30_000;

export type EngineState = {
  phase: Phase;
  detail: string;
  text: string;
  config: Config | null;
  leading: boolean;
  paused: boolean;
  modelReady: boolean;
  enrolling: boolean;
};

type Translate = (key: string, values?: Record<string, unknown>) => string;

function readPaused(): boolean {
  try {
    return localStorage.getItem(PAUSED_KEY) === "1";
  } catch {
    return false;
  }
}

async function deliver(command: Command, signal: AbortSignal): Promise<Delivered> {
  traceJarvis("jarvis.deliver", `to ${command.target?.code || command.target?.kind || "the target"}: "${command.text}"`, { text: command.text, target: command.target ?? null });
  const sent = await rpc<{ id?: number; error?: string }>("deliver", { command });
  if (sent.error || !sent.id) return { state: "error", error: sent.error };
  const started = Date.now();
  while (!signal.aborted && Date.now() - started < POLL_LIMIT_MS) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    const outcome = await rpc<Delivered>("delivery", { id: sent.id });
    if (outcome.state !== "sending") return outcome;
  }
  return { state: "sending" };
}

let state: EngineState = {
  phase: "off",
  detail: "",
  text: "",
  config: null,
  leading: false,
  paused: readPaused(),
  modelReady: false,
  enrolling: false,
};
const watchers = new Set<() => void>();
let level = 0;
let levelSent = 0;
/** How often the level goes over the channel to the home screen. */
const LEVEL_EVERY_MS = 50;
let users = 0;
let stopAll: (() => void) | null = null;
let translate: Translate = (key) => key;
let panelLocale = "en";

function update(change: Partial<EngineState>) {
  state = { ...state, ...change };
  watchers.forEach((watch) => watch());
  assistant.setActive(state.leading && !state.paused && !state.enrolling && state.modelReady);
}

const assistant: Assistant = new Assistant({
  // every transcription goes to the trace: what it heard, wake word or not
  transcribe: async (file, model, language) => {
    const heard = await transcribe(file, model, language);
    traceJarvis("jarvis.heard", `heard: "${heard.text}"`, { text: heard.text, language: heard.language, model });
    return heard;
  },
  trace: traceJarvis,
  // The POM Chat itself (host 14): the open conversation, with its plugin
  // tools (`@harness` starts an agent) and events. An older POM answers
  // without the Chat screen and without tools (`chat.ask`).
  ask: async (text, options) => {
    traceJarvis("jarvis.chat_send", `to the Chat: "${text}"${options.said ? ` (said: "${options.said}")` : ""}`, { text, said: options.said ?? null });
    return hostVersion() >= 14
      ? { text: await chatSend(text, options.system, options.onProgress, options.said, (name) => {
          traceJarvis("jarvis.chat_tool", `the Chat called ${name} for "${text}"`, { text, tool: name });
          options.onTool?.(name);
        }), model: "", session: "" }
      : chatAsk(text, options);
  },
  microturnCall: llmTurnAvailability().available
    ? (request, signal) => llmTurn(request, signal)
    : undefined,
  deliver,
  // POM 15 tells each tool call: the assistant says a few, the model announces none
  toolSteps: hostVersion() >= 15,
  speak: (words, onLevel) =>
    say(spokenText(words, speechMessage(assistant.speechLocale, "say.code")), {
      voice: state.config?.voice ?? "",
      rate: state.config?.rate ?? 1,
      lang: assistant.speechLocale,
      onLevel,
      synthesize: networkSynthesize(),
    }),
  onPhase: (phase, detail, text) => {
    state = { ...state, phase, detail, text };
    watchers.forEach((watch) => watch());
    channel?.post({ type: "phase", phase, detail });
  },
  onLevel: (value) => {
    level = value;
    // the home screen may be another document: tell it, a few times a second
    const now = Date.now();
    if (now - levelSent >= LEVEL_EVERY_MS) {
      levelSent = now;
      channel?.post({ type: "level", value });
    }
  },
  t: (key, values) => translate(key, values),
  panelLocale: () => panelLocale,
});

let channel: ReturnType<typeof openChannel> | null = null;

function load() {
  rpc<{ config?: Config }>("config").then(
    (reply) => {
      if (!reply.config) return;
      assistant.configure(reply.config);
      update({ config: reply.config });
      void checkModel();
    },
    () => {},
  );
}

/** The chosen speech-to-text model must be served right now. */
async function checkModel() {
  const model = state.config?.model;
  if (!model || !state.leading) return update({ modelReady: false });
  try {
    const models = await audioModels();
    update({ modelReady: models.includes(model) });
  } catch {
    update({ modelReady: false });
  }
}

function start() {
  if (!assistantSupported()) return;
  // the voice needs the page's audio unlocked by a click or key before it speaks
  prepareAudio();
  load();
  const timer = setInterval(() => {
    load();
  }, REFRESH_MS);
  const leader = voiceLeader((leading) => {
    update({ leading });
    void checkModel();
  });
  update({ leading: leader.leading });
  channel = openChannel((message) => {
    if (message.type === "config-changed") load();
    else if (message.type === "enrolling") update({ enrolling: message.active });
    else if (message.type === "phase?") channel?.post({ type: "phase", phase: state.phase, detail: state.detail });
    else if (message.type === "say" && state.leading) void assistant.say(message.text);
    else if (message.type === "listen") listen();
  });
  // The Chat answered an event of a conversation Jarvis spoke in (an agent finished).
  const stopReplies = onChatReply((reply) => {
    if (state.leading && !state.paused && reply.text.trim()) void assistant.say(reply.text);
  });
  // A plugin of this machine asks the assistant to say something.
  const stopSay = onPomEvent("plugin.message", (event) => {
    const payload = event.payload as { type?: string; payload?: { text?: unknown } };
    if (payload.type !== "jarvis.say" || typeof payload.payload?.text !== "string") return;
    if (state.leading) void assistant.say(payload.payload.text);
  });
  // Ctrl+J listens now, Esc stops: anywhere in the panel, its frames included
  const stopKeys = watchShortcuts((shortcut) => {
    if (shortcut === "cancel") {
      if (state.phase === "idle" || state.phase === "off") return false;
      assistant.cancel();
      return true;
    }
    if (state.paused || !state.config?.enabled) return false;
    // another tab holds the microphone: it listens
    if (!state.leading) channel?.post({ type: "listen" });
    else listen();
    return true;
  });
  stopAll = () => {
    clearInterval(timer);
    leader.unsubscribe();
    stopSay();
    stopReplies();
    stopKeys();
    channel?.close();
    channel = null;
    assistant.dispose();
  };
}

/** Keeps the assistant running while the calling component is mounted. */
export function useEngine(t: Translate, locale: string): EngineState {
  translate = t;
  panelLocale = locale || panelLocale;
  useEffect(() => {
    users += 1;
    if (users === 1) start();
    return () => {
      users -= 1;
      if (users === 0) {
        stopAll?.();
        stopAll = null;
      }
    };
  }, []);
  return useSyncExternalStore(
    (watch) => {
      watchers.add(watch);
      return () => watchers.delete(watch);
    },
    () => state,
  );
}

/** The loudness the waves follow: the microphone while listening, the voice while speaking. */
export function readLevel(): number {
  return level;
}

/**
 * Starts listening now, without the wake word (a click on the orb). Only the
 * leading tab listens: another document asks over the channel instead
 * (`{type: "listen"}`), which this one also obeys when it leads.
 */
export function listen(): boolean {
  if (!state.leading || state.paused || state.enrolling || !state.modelReady) return false;
  // the click is a user gesture: the voice may play after it
  prepareAudio();
  return assistant.listenNow();
}

export function cancel() {
  assistant.cancel();
}

export function togglePause() {
  const paused = !state.paused;
  try {
    localStorage.setItem(PAUSED_KEY, paused ? "1" : "0");
  } catch {
    // private mode: the choice lasts for this tab
  }
  if (paused) assistant.cancel();
  update({ paused });
}

/** Whether the assistant may listen here at all (settings on, a host that can). */
export function available(current: EngineState): boolean {
  return assistantSupported() && !!current.config?.enabled;
}

/** Awake: something to show beside the dock. */
export function awake(phase: Phase): boolean {
  return phase === "listening" || phase === "thinking" || phase === "speaking" || phase === "error";
}
