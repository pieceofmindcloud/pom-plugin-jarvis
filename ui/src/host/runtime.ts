/**
 * The only place, with `ready.ts`, that touches `globalThis.__POM_HOST__`.
 *
 * The POM exposes React, its design kit, i18n, the events protocol and the
 * plugin RPC on that object; `build.mjs` swaps the `react` imports for it, so
 * the bundle never carries a second React. Every helper degrades on an older
 * host instead of throwing at import time.
 */
import { useEffect, useRef, useState } from "react";
import type { ComponentType, ReactNode } from "react";

declare const __POM_PLUGIN_CODE__: string;

type I18nHook = () => { t: (key: string, values?: Record<string, unknown>) => string; locale?: string };

export type Tone = "neutral" | "iris" | "aqua" | "amber" | "rose" | "sky" | "lime";

/** The part of the POM design kit (`components/ui.tsx`) the screens draw with. */
export type HostUi = {
  PageHeader: ComponentType<{ title: string; subtitle?: ReactNode; actions?: ReactNode }>;
  Panel: ComponentType<{ className?: string; children?: ReactNode }>;
  PanelHeader: ComponentType<{ title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }>;
  Button: ComponentType<{
    variant?: "primary" | "outline" | "ghost" | "danger";
    size?: "sm" | "md";
    loading?: boolean;
    disabled?: boolean;
    onClick?: () => void;
    children?: ReactNode;
  }>;
  Badge: ComponentType<{ tone?: Tone; mono?: boolean; children: ReactNode }>;
  KeyValue: ComponentType<{ label: string; children: ReactNode }>;
  Empty: ComponentType<{ title: string; icon?: ReactNode; action?: ReactNode; children?: ReactNode }>;
  ErrorState: ComponentType<{ title?: string; error: unknown; onRetry?: () => void }>;
};

/** Protocol shared by every POM -> plugin event and plugin -> POM command. */
export const EVENTS_PROTOCOL = "pom-plugin-events/v1";
const EVENT_DOM = "pom:plugin-event";
const REQUEST_DOM = "pom:plugin-request";

export type PomEventType =
  | "locale.changed"
  | "theme.changed"
  | "preferences.changed"
  | "notification.received"
  | "notification.response"
  | "deployment.started"
  | "model.serving"
  | "model.stopped"
  | "loader.retry"
  | "plugin.message";

export type PomEvent<P = Record<string, unknown>> = {
  protocol: typeof EVENTS_PROTOCOL;
  id: string;
  type: PomEventType;
  target: string;
  source: "pom";
  at: string;
  payload: P;
};

export type NotifyRequest = {
  title: string;
  body?: string;
  level?: "info" | "success" | "warning" | "error";
  /** `local` (default): a toast here. `network`: every node, through the network Chat. */
  scope?: "local" | "network";
};

export type ConfirmRequest = {
  title: string;
  body?: string;
  acceptLabel?: string;
  cancelLabel?: string;
  tone?: "primary" | "danger";
  /** `notification` (default): in the POM bell. `dialog`: a modal now. */
  display?: "notification" | "dialog";
};

export type NotificationResponse = {
  request_id: string;
  kind: "notify" | "confirm" | "loader";
  action: "delivered" | "failed" | "accepted" | "cancelled";
  error?: string;
};

type Handler = (event: PomEvent) => void;

type ScopedApi = {
  events: { subscribe: (type: PomEventType | "*", handler: Handler, options?: { replay?: boolean }) => () => void };
  notifications: {
    notify: (request: NotifyRequest) => Promise<NotificationResponse>;
    confirm: (request: ConfirmRequest) => Promise<NotificationResponse>;
  };
  rpc?: <T = unknown>(op: string, params?: unknown) => Promise<T>;
  loader?: HostLoader;
  /** Host version 11: the network's speech-to-text models. */
  audio?: {
    models: () => Promise<string[]>;
    transcribe: (file: Blob, options: { model: string; language?: string }) => Promise<Transcript>;
  };
  /** Host version 11 (`send`) and 12 (`ask`): the POM Chat. */
  chat?: {
    /** Host version 14: a submitted text resolves with the Chat's reply; before, nothing. */
    send: (
      text: string,
      options?: {
        submit?: boolean;
        instruction?: string;
        onProgress?: (text: string) => void;
        /** Host version 15. */
        said?: string;
        /** Host version 15. */
        onTool?: (call: { name: string; arguments: string }) => void;
      },
    ) => Promise<ChatReply> | void;
    /** Host version 14: the Chat answered again after an event of a conversation this plugin spoke in. */
    onReply?: (handler: (reply: ChatReply) => void) => () => void;
    ask?: (text: string, options?: { model?: string; system?: string; signal?: AbortSignal }) => Promise<ChatAnswer>;
  };
  /** Host version 12: which tab of the browser listens to the microphone. */
  voice?: { leader: (onChange?: (leading: boolean) => void) => { leading: boolean; unsubscribe: () => void } };
  /** Host version 13: the network's text to speech voices. */
  speech?: {
    voices: () => Promise<NetworkVoice[]>;
    speak: (text: string, options: { voice: string; speed?: number; signal?: AbortSignal }) => Promise<Blob>;
  };
  /** Host version 16: calls a route on a plugin engine. */
  engine?: {
    call: (engineCode: string, path: string, body: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
    models: (engineCode: string) => Promise<string[]>;
  };
  /** Host version 16: sends a short turn to the model currently served by POM. */
  llm?: {
    turn: (body: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
  };
};

export type Transcript = { text: string; language: string; duration: number };
export type ChatAnswer = { text: string; model: string; session: string };

type LoaderText = { title?: string; message?: string };

/** POM's loader and installer over this plugin's screen (host version 7). */
type HostLoader = {
  show: (request?: LoaderText) => Promise<NotificationResponse>;
  progress: (request: LoaderText & { progress: number }) => Promise<NotificationResponse>;
  error: (request: LoaderText & { message: string; retry?: boolean }) => Promise<NotificationResponse>;
  success: (request?: LoaderText) => Promise<NotificationResponse>;
  hide: () => Promise<NotificationResponse>;
};

/**
 * The POM's log terminal (`components.Terminal`, host version 9): the one the
 * cluster console and the Logs screen draw. Lines are strings or records; it
 * follows the end and copies on its own. Draw any engine or service output
 * with it instead of a terminal of your own.
 */
export type HostTerminal = ComponentType<{
  lines: Array<string | { source?: string; time?: string; level?: string; text: string }>;
  loading?: boolean;
  empty?: { title: string; hint?: string };
  compact?: boolean;
  className?: string;
}>;

type PomHost = {
  version?: number;
  ui: HostUi;
  components?: { Terminal?: HostTerminal };
  format: { bytes: (value: number | null | undefined) => string };
  hooks: { useI18n: I18nHook };
  api?: { get: <T>(path: string) => Promise<T> };
  context?: () => { locale: string; theme: "light" | "dark" };
  plugin?: (code: string) => ScopedApi;
};

function host(): PomHost {
  const current = (globalThis as typeof globalThis & { __POM_HOST__?: PomHost }).__POM_HOST__;
  if (!current) throw new Error("POM host SDK is not installed");
  return current;
}

function maybeHost(): PomHost | undefined {
  return (globalThis as typeof globalThis & { __POM_HOST__?: PomHost }).__POM_HOST__;
}

/** The host SDK version: 2 events, 4 RPC, 6 `ready()`, 7 the loader, 16 engine calls and LLM turns. */
export function hostVersion(): number {
  return maybeHost()?.version ?? 1;
}

/** Whether SDK 16's plugin engine bridge is present, with a user-facing reason. */
export function engineAvailability(): { available: boolean; reason?: string } {
  if (hostVersion() < 16) return { available: false, reason: "needsHost16" };
  const engine = scoped()?.engine;
  if (typeof engine?.call !== "function" || typeof engine?.models !== "function") {
    return { available: false, reason: "engineUnavailable" };
  }
  return { available: true };
}

/** The models served by a network engine (host version 16). */
export function engineModels(engineCode: string): Promise<string[]> {
  const availability = engineAvailability();
  if (!availability.available) return Promise.reject(new Error(availability.reason));
  return scoped()!.engine!.models(engineCode);
}

/** Calls an engine route (host version 16). */
export function engineCall<T>(engineCode: string, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const availability = engineAvailability();
  if (!availability.available) return Promise.reject(new Error(availability.reason));
  return scoped()!.engine!.call(engineCode, path, body, signal ? { signal } : undefined) as Promise<T>;
}

/** Whether SDK 16's model-agnostic short-turn call is present. */
export function llmTurnAvailability(): { available: boolean; reason?: string } {
  if (hostVersion() < 16) return { available: false, reason: "needsHost16" };
  if (typeof scoped()?.llm?.turn !== "function") return { available: false, reason: "llmUnavailable" };
  return { available: true };
}

/** Sends a turn to whichever model and engine POM is serving now (host version 16). */
export function llmTurn<T>(body: unknown, signal?: AbortSignal): Promise<T> {
  const availability = llmTurnAvailability();
  if (!availability.available) return Promise.reject(new Error(availability.reason));
  return scoped()!.llm!.turn(body, signal ? { signal } : undefined) as Promise<T>;
}

/** The POM's own components, so the screen looks like the rest of the panel. */
/** The POM's log terminal, or `null` on a host older than version 9 (draw a plain block then). */
export function hostTerminal(): HostTerminal | null {
  return maybeHost()?.components?.Terminal ?? null;
}

export function ui(): HostUi {
  return host().ui;
}

export function formatBytes(value: number): string {
  return host().format.bytes(value);
}

/** Translations of this plugin; the build prefixes every key with the plugin code. */
export function usePluginI18n(): ReturnType<I18nHook> {
  const { t, locale } = host().hooks.useI18n();
  return { t: (key: string, values?: Record<string, unknown>) => t(`${__POM_PLUGIN_CODE__}.${key}`, values), locale };
}

function scoped(): ScopedApi | null {
  const current = maybeHost();
  return typeof current?.plugin === "function" ? current.plugin(__POM_PLUGIN_CODE__) : null;
}

/** Calls the plugin's `rpc.<op>` (host version 4). A refusal arrives as `{error}` in the reply. */
export function rpc<T>(op: string, params?: unknown): Promise<T> {
  const api = scoped();
  if (typeof api?.rpc !== "function") {
    return Promise.reject(new Error("this POM version has no plugin RPC"));
  }
  return api.rpc<T>(op, params);
}

/**
 * GET of one of the node's own routes (`/api/ui/...`) through the panel's
 * API client, which carries the panel's credentials (the connection key
 * beside the session cookie); a bare `fetch` sends only the cookie and the
 * routes that need the key answer 401.
 */
export function getNode<T>(path: string): Promise<T> {
  const api = maybeHost()?.api;
  if (!api) return Promise.reject(new Error("POM host API is not installed"));
  return api.get<T>(path);
}

/** GET through the node's proxy to the plugin's own loopback server (`ui.upstream`). */
export function getUpstream<T>(path: string): Promise<T> {
  const api = maybeHost()?.api;
  if (!api) return Promise.reject(new Error("POM host API is not installed"));
  return api.get<T>(`${upstreamPrefix()}/${path.replace(/^\/+/, "")}`);
}

/** Same-origin prefix of the plugin's upstream, for iframes, fetch POSTs and WebSockets. */
export function upstreamPrefix(): string {
  return `/api/ui/plugins/${encodeURIComponent(__POM_PLUGIN_CODE__)}/proxy`;
}

/** URL of an asset this plugin declares in `ui/manifest.json`. */
export function assetUrl(path: string): string {
  return `/api/ui/plugins/${encodeURIComponent(__POM_PLUGIN_CODE__)}/assets/${path}`;
}

function reachesThisPlugin(event: PomEvent): boolean {
  return event.protocol === EVENTS_PROTOCOL && (event.target === "*" || event.target === __POM_PLUGIN_CODE__);
}

/**
 * Subscribe to POM events. Uses the SDK when the host provides it and falls
 * back to the `pom:plugin-event` DOM channel. Returns the unsubscribe function.
 */
export function onPomEvent(type: PomEventType | "*", handler: Handler, replay = false): () => void {
  const api = scoped();
  if (api) return api.events.subscribe(type, handler, { replay });
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<PomEvent>).detail;
    if (!detail || !reachesThisPlugin(detail)) return;
    if (type === "*" || detail.type === type) handler(detail);
  };
  window.addEventListener(EVENT_DOM, listener);
  return () => window.removeEventListener(EVENT_DOM, listener);
}

/** React helper: calls `handler` for each matching event while mounted. */
export function usePomEvent(type: PomEventType | "*", handler: Handler, replay = false): void {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => onPomEvent(type, (event) => latest.current(event), replay), [type, replay]);
}

/** Current locale and theme, kept up to date by `locale.changed` and `theme.changed`. */
export function usePomContext(): { locale: string; theme: "light" | "dark" } {
  const initial = maybeHost()?.context?.() ?? {
    locale: document.documentElement.lang || "en",
    theme: document.documentElement.dataset.theme === "light" ? "light" : "dark",
  };
  const [context, setContext] = useState(initial);
  usePomEvent("locale.changed", (event) => {
    const locale = event.payload.locale;
    if (typeof locale === "string") setContext((current) => ({ ...current, locale }));
  });
  usePomEvent("theme.changed", (event) => {
    const theme = event.payload.theme;
    if (theme === "light" || theme === "dark") setContext((current) => ({ ...current, theme }));
  });
  return context;
}

function randomId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto?.getRandomValues?.(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Command sent through the DOM channel; the answer is a `notification.response` event. */
function commandThroughDom(type: "notification.notify" | "notification.confirm", payload: NotifyRequest | ConfirmRequest) {
  const id = randomId();
  return new Promise<NotificationResponse>((resolve) => {
    const stop = onPomEvent("notification.response", (event) => {
      const response = event.payload as unknown as NotificationResponse;
      if (response.request_id !== id) return;
      stop();
      resolve(response);
    });
    window.dispatchEvent(new CustomEvent(REQUEST_DOM, {
      detail: { protocol: EVENTS_PROTOCOL, id, type, plugin_code: __POM_PLUGIN_CODE__, payload },
    }));
  });
}

/** Shows a notice here (`scope: "local"`) or to every node of the network. */
export function notify(request: NotifyRequest): Promise<NotificationResponse> {
  const api = scoped();
  return api ? api.notifications.notify(request) : commandThroughDom("notification.notify", request);
}

/** Asks this user to accept or cancel; resolves with the answer. */
export function confirm(request: ConfirmRequest): Promise<NotificationResponse> {
  const api = scoped();
  return api ? api.notifications.confirm(request) : commandThroughDom("notification.confirm", request);
}

const noLoader = (): Promise<NotificationResponse> =>
  Promise.resolve({ request_id: "", kind: "loader", action: "failed", error: "host_unavailable" });

/**
 * POM draws the loader and the installer; the plugin only says what is going
 * on. While the plugin holds one of these states its screen stays covered,
 * `ready()` included; `hide()` or the end of `success()` opens it. On a host
 * older than version 7 every call resolves `failed`.
 */
export const loader: HostLoader = {
  show: (request = {}) => scoped()?.loader?.show(request) ?? noLoader(),
  progress: (request) => scoped()?.loader?.progress(request) ?? noLoader(),
  error: (request) => scoped()?.loader?.error(request) ?? noLoader(),
  success: (request = {}) => scoped()?.loader?.success(request) ?? noLoader(),
  hide: () => scoped()?.loader?.hide() ?? noLoader(),
};

/** "Try again" on the loader's error. Returns the unsubscribe function. */
export function onLoaderRetry(handler: () => void): () => void {
  return onPomEvent("loader.retry", () => handler());
}

/** The network's ready audio models (host version 11), or an error on an older POM. */
export function audioModels(): Promise<string[]> {
  const api = scoped();
  if (typeof api?.audio?.models !== "function") {
    return Promise.reject(new Error("this POM version cannot transcribe for plugins (needs host version 11)"));
  }
  return api.audio.models();
}

/** Transcribes `file` on one of the network's audio models (host version 11). */
export function transcribe(file: Blob, model: string, language = ""): Promise<Transcript> {
  const api = scoped();
  if (typeof api?.audio?.transcribe !== "function") {
    return Promise.reject(new Error("this POM version cannot transcribe for plugins (needs host version 11)"));
  }
  return api.audio.transcribe(file, { model, language: language || undefined });
}

/** Asks the network's model and waits for the reply, without the Chat screen (host version 12). */
/** The Chat's reply to a turn (host version 14). */
export type ChatReply = { text: string; error?: string; followUp?: boolean };

/**
 * Sends `text` as a turn of the POM Chat, the open conversation with its
 * plugin tools and events, and resolves with the reply (host version 14).
 */
export async function chatSend(
  text: string,
  instruction?: string,
  onProgress?: (text: string) => void,
  said?: string,
  onTool?: (name: string) => void,
): Promise<string> {
  const api = scoped();
  if (hostVersion() < 14 || typeof api?.chat?.send !== "function") {
    throw new Error("this POM version cannot hand a reply back from the Chat (needs host version 14)");
  }
  const reply = await api.chat.send(text, {
    submit: true,
    ...(instruction ? { instruction } : {}),
    ...(onProgress ? { onProgress } : {}),
    // host 15: the Chat shows what the person said, with the routine's request in a chip
    ...(said !== undefined && hostVersion() >= 15 ? { said } : {}),
    ...(onTool && hostVersion() >= 15 ? { onTool: (call: { name: string }) => onTool(call.name) } : {}),
  });
  if (!reply) throw new Error("the Chat gave no reply");
  if (reply.error && !reply.text) throw new Error(reply.error);
  return reply.text;
}

/** The Chat's later replies in a conversation Jarvis spoke in; nothing on an older host. */
export function onChatReply(handler: (reply: ChatReply) => void): () => void {
  const api = scoped();
  return typeof api?.chat?.onReply === "function" ? api.chat.onReply(handler) : () => {};
}

export function chatAsk(text: string, options: { model?: string; system?: string; signal?: AbortSignal } = {}): Promise<ChatAnswer> {
  const api = scoped();
  if (typeof api?.chat?.ask !== "function") {
    return Promise.reject(new Error("this POM version cannot answer a plugin (needs host version 12)"));
  }
  return api.chat.ask(text, options);
}

/** The models the network serves, for the Chat target's choice. */
export function chatModels(): Promise<string[]> {
  const api = maybeHost()?.api;
  if (!api) return Promise.resolve([]);
  return api.get<{ data?: Array<{ id: string }> }>("/v1/models").then((r) => (r.data ?? []).map((m) => m.id));
}

/**
 * Whether this tab is the browser's one that listens (host version 12). An
 * older POM has no election: every tab leads.
 */
export function voiceLeader(onChange: (leading: boolean) => void): { leading: boolean; unsubscribe: () => void } {
  const api = scoped();
  if (typeof api?.voice?.leader !== "function") return { leading: true, unsubscribe: () => {} };
  return api.voice.leader(onChange);
}

/** Whether the host offers what the assistant needs (version 12). */
export function assistantSupported(): boolean {
  return hostVersion() >= 12;
}

/** A voice of the network (`pom-plugin-tts`): `id` is `<engine>:<name>`. */
export type NetworkVoice = { id: string; engine: string; name: string; lang: string; gender: string; machines: string[] };

/** The network's voices (host version 13); empty on an older host or a failure. */
export async function networkVoices(): Promise<NetworkVoice[]> {
  const api = scoped();
  if (typeof api?.speech?.voices !== "function") return [];
  try {
    return await api.speech.voices();
  } catch {
    return [];
  }
}

/** The host's text to speech (version 13), or `undefined` when it has none. */
export function networkSynthesize():
  | ((text: string, options: { voice: string; speed: number; signal: AbortSignal }) => Promise<Blob>)
  | undefined {
  const api = scoped();
  const speech = api?.speech;
  return typeof speech?.speak === "function" ? (text, options) => speech.speak(text, options) : undefined;
}
