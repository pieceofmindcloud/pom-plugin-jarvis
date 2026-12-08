/**
 * The assistant over every screen (`shell.overlay`, host SDK 12). The POM
 * mounts it once per tab in a pointer-transparent layer; only its own
 * elements take the pointer back.
 *
 * It listens only in the tab that leads (`voice.leader`), while the settings
 * allow it, a speech-to-text model is ready and no enrollment holds the
 * microphone. Idle, it draws a small microphone mark in the corner (a click
 * pauses or resumes listening, kept in this browser); after the wake word the
 * card rises with the waves, then thinks and speaks. Esc or a click on the
 * card stops it. Any plugin makes it speak with a `jarvis.say` message.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  assistantSupported,
  audioModels,
  chatAsk,
  networkSynthesize,
  onPomEvent,
  rpc,
  transcribe,
  usePluginI18n,
  usePomContext,
  voiceLeader,
} from "../host/runtime";
import { Assistant, type Config, type Delivered } from "../voice/assistant";
import { openChannel, type Phase } from "../voice/channel";
import { say, spokenText } from "../voice/speak";
import type { Command } from "../voice/listener";
import { Waves } from "./Waves";

const PAUSED_KEY = "pom-jarvis.paused";
/** How often a delivery's outcome is asked, and for how long at most. */
const POLL_MS = 700;
const POLL_LIMIT_MS = 20_000;
/** The settings are read again now and then: another machine's change, a model that came up. */
const REFRESH_MS = 30_000;

function readPaused(): boolean {
  try {
    return localStorage.getItem(PAUSED_KEY) === "1";
  } catch {
    return false;
  }
}

async function deliver(command: Command, signal: AbortSignal): Promise<Delivered> {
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

export function Overlay() {
  const { t, locale } = usePluginI18n();
  const { locale: pomLocale } = usePomContext();
  const [phase, setPhase] = useState<Phase>("off");
  const [detail, setDetail] = useState("");
  const [text, setText] = useState("");
  const [paused, setPaused] = useState(readPaused);
  const [config, setConfig] = useState<Config | null>(null);
  const [modelReady, setModelReady] = useState(false);
  const [leading, setLeading] = useState(false);
  const [enrolling, setEnrolling] = useState(false);
  const level = useRef(0);
  const configRef = useRef<Config | null>(null);
  configRef.current = config;
  const tRef = useRef(t);
  tRef.current = t;
  const lang = (config?.language || locale || pomLocale || "en").replace("_", "-");
  const langRef = useRef(lang);
  langRef.current = lang;
  const channel = useRef<ReturnType<typeof openChannel> | null>(null);
  const reducedMotion = useMemo(
    () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches,
    [],
  );

  const assistant = useMemo(
    () =>
      new Assistant({
        transcribe,
        ask: chatAsk,
        deliver,
        speak: (words, onLevel) =>
          say(spokenText(words, tRef.current("say.code")), {
            voice: configRef.current?.voice ?? "",
            rate: configRef.current?.rate ?? 1,
            lang: langRef.current,
            onLevel,
            synthesize: networkSynthesize(),
          }),
        onPhase: (next, line, shown) => {
          setPhase(next);
          setDetail(line);
          if (shown || next === "idle" || next === "off") setText(shown);
          channel.current?.post({ type: "phase", phase: next, detail: line });
        },
        onLevel: (value) => (level.current = value),
        t: (key, values) => tRef.current(key, values),
      }),
    [],
  );

  const leadingRef = useRef(leading);
  leadingRef.current = leading;

  const load = useCallback(() => {
    rpc<{ config?: Config }>("config").then((reply) => reply.config && setConfig(reply.config), () => {});
  }, []);

  useEffect(() => {
    if (!assistantSupported()) return;
    load();
    const timer = setInterval(load, REFRESH_MS);
    const leader = voiceLeader(setLeading);
    setLeading(leader.leading);
    channel.current = openChannel((message) => {
      if (message.type === "config-changed") load();
      else if (message.type === "enrolling") setEnrolling(message.active);
      else if (message.type === "phase?") channel.current?.post({ type: "phase", phase: assistant.current });
      else if (message.type === "say" && leadingRef.current) void assistant.say(message.text);
    });
    // A plugin of this machine asks the assistant to say something.
    const stopSay = onPomEvent("plugin.message", (event) => {
      const payload = event.payload as { type?: string; payload?: { text?: unknown } };
      if (payload.type !== "jarvis.say" || typeof payload.payload?.text !== "string") return;
      if (leadingRef.current) void assistant.say(payload.payload.text);
    });
    return () => {
      clearInterval(timer);
      leader.unsubscribe();
      stopSay();
      channel.current?.close();
      channel.current = null;
      assistant.dispose();
    };
  }, [assistant, load]);

  // The chosen speech-to-text model must be served right now.
  useEffect(() => {
    if (!config?.model || !leading) return setModelReady(false);
    let live = true;
    const check = () =>
      audioModels().then(
        (models) => live && setModelReady(models.includes(config.model)),
        () => live && setModelReady(false),
      );
    void check();
    const timer = setInterval(check, REFRESH_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [config?.model, leading]);

  useEffect(() => {
    if (config) assistant.configure(config);
  }, [assistant, config]);

  useEffect(() => {
    assistant.setActive(leading && !paused && !enrolling && modelReady);
  }, [assistant, leading, paused, enrolling, modelReady]);

  useEffect(() => {
    if (phase === "idle" || phase === "off") return;
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && assistant.cancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [assistant, phase]);

  const togglePause = () => {
    const next = !paused;
    setPaused(next);
    try {
      localStorage.setItem(PAUSED_KEY, next ? "1" : "0");
    } catch {
      // private mode: the choice lasts for this tab
    }
  };

  const readLevel = useCallback(() => level.current, []);

  if (!assistantSupported() || !config?.enabled || !leading) return null;
  const awake = phase === "listening" || phase === "thinking" || phase === "speaking" || phase === "error";
  const listening = phase === "idle" || awake;
  const word = config.wake_words[0] ?? "";

  return (
    <div className="pb-overlay">
      {awake ? (
        <div
          className={`pb-assistant pb-assistant-${phase}`}
          role="status"
          title={t("overlay.stopHint")}
          onClick={() => assistant.cancel()}
        >
          <div className="pb-assistant-glow" aria-hidden="true" />
          <Waves phase={phase} level={readLevel} reducedMotion={reducedMotion} />
          <div className="pb-assistant-text">
            <span className="pb-assistant-detail">{phase === "error" ? t("overlay.error") : detail}</span>
            {text || phase === "error" ? <p>{phase === "error" ? detail : text}</p> : null}
          </div>
        </div>
      ) : null}
      <button
        type="button"
        className={`pb-mark ${listening && !paused ? "pb-mark-on" : ""}`}
        onClick={togglePause}
        title={
          paused
            ? t("overlay.resume")
            : !modelReady
              ? t("overlay.noModel")
              : t("overlay.idle", { word })
        }
        aria-label={paused ? t("overlay.resume") : t("overlay.pause")}
        aria-pressed={!paused}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3"
          />
          {paused ? <path stroke="currentColor" strokeWidth="2" strokeLinecap="round" d="M4 4l16 16" /> : null}
        </svg>
      </button>
    </div>
  );
}
