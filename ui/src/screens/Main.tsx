/**
 * The assistant's home: a HUD with the reactor (its phase), a greeting, the
 * network at a glance (models in service, requests in flight, plugins and
 * what each one lists: the Harness's agents, OpenMausBot's bots), the
 * routines, and the settings (wake words and enrollment, the speech-to-text
 * model, the default target, the voice, the conversation). The listening
 * itself is the overlay's (`Overlay.tsx`), on every screen; saving tells it
 * through the channel, and it reports its phase back here.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  hostVersion,
  assistantSupported,
  audioModels,
  chatModels,
  engineAvailability,
  engineModels,
  networkSynthesize,
  networkVoices,
  rpc,
  transcribe,
  usePluginI18n,
  type NetworkVoice,
} from "../host/runtime";
import { useScreenReady } from "../host/ready";
import { encodeWav } from "../voice/audio";
import type { Config, Target } from "../voice/assistant";
import { openChannel, type Phase } from "../voice/channel";
import { recordTake } from "../voice/listener";
import { newRoutine, type Routine } from "../voice/routine";
import { browserVoices, say } from "../voice/speak";
import { variantsFrom } from "../voice/wake";

type PluginTarget = {
  code: string;
  running: boolean;
  tools: Array<{ name: string; description: string; arguments: string[] }>;
};

type Counter = { code: string; what: string; count: number | null };
type Overview = { counters: Counter[]; plugins?: number; running?: number; loading?: boolean };
type Network = { models: number | null; serving: number | null; inFlight: number | null; machines: number | null };

const TAKES = 3;
const AGENTS = ["pi", "claude", "codex", "goose", "opencode"];
const REFRESH_MS = 10_000;

/** The node's own screens' data, read with the panel's session (same origin). */
async function readNetwork(): Promise<Network> {
  const out: Network = { models: null, serving: null, inFlight: null, machines: null };
  const get = async (path: string) => {
    const response = await fetch(path, { credentials: "same-origin", headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  };
  await Promise.all([
    get("/api/ui/cluster").then(
      (cluster: { peers?: Array<{ load: number | null; unreachable?: string | null }> }) => {
        const peers = cluster.peers ?? [];
        out.machines = peers.filter((p) => !p.unreachable).length;
        const loads = peers.map((p) => p.load).filter((l): l is number => typeof l === "number");
        out.inFlight = loads.length ? loads.reduce((a, b) => a + b, 0) : peers.length ? null : 0;
      },
      () => {},
    ),
    get("/api/ui/deployments").then(
      (reply: { deployments?: Array<{ serving: boolean }> }) => {
        const list = reply.deployments ?? [];
        out.models = list.length;
        out.serving = list.filter((d) => d.serving).length;
      },
      () => {},
    ),
  ]);
  return out;
}

function greeting(t: (k: string) => string): string {
  const hour = new Date().getHours();
  return t(hour < 12 ? "home.morning" : hour < 18 ? "home.afternoon" : "home.evening");
}

/** A HUD card: corner brackets, a title with its bar, content. */
function Card({ title, subtitle, action, children }: { title: string; subtitle?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="pb-card">
      <i className="pb-corner pb-tl" />
      <i className="pb-corner pb-tr" />
      <i className="pb-corner pb-bl" />
      <i className="pb-corner pb-br" />
      <header className="pb-card-head">
        <div>
          <h2 className="pb-label">{title}</h2>
          {subtitle ? <p className="pb-sub">{subtitle}</p> : null}
        </div>
        {action}
      </header>
      {children}
    </section>
  );
}

function Stat({ value, label, hint }: { value: number | null | undefined; label: string; hint?: string }) {
  return (
    <div className="pb-stat">
      <i className="pb-corner pb-tl" />
      <i className="pb-corner pb-br" />
      <strong>{value == null ? "-" : value}</strong>
      <span>{label}</span>
      {hint ? <small>{hint}</small> : null}
    </div>
  );
}

/** Where a text goes: the Chat, the Harness, a plugin's event or one of its tools. */
function TargetPicker({
  target,
  plugins,
  harness,
  onChange,
  showChatModel,
  llms,
}: {
  target: Target;
  plugins: PluginTarget[];
  harness: boolean;
  onChange: (patch: Partial<Target>) => void;
  showChatModel: boolean;
  llms: string[];
}) {
  const { t } = usePluginI18n();
  const chosen = plugins.find((p) => p.code === target.code);
  const tool = chosen?.tools.find((x) => x.name === target.tool);
  const value = target.kind === "chat" || target.kind === "harness" ? target.kind : `${target.kind}:${target.code}`;
  const others = plugins.filter((p) => p.code !== "harness");
  return (
    <div className="pb-grid">
      <label className="pb-field">
        <span>{t("settings.target")}</span>
        <select
          className="pb-input"
          value={value}
          onChange={(e) => {
            const [kind, code = ""] = e.target.value.split(":");
            const first = plugins.find((p) => p.code === code)?.tools[0];
            onChange({
              kind: kind as Target["kind"],
              code,
              tool: kind === "tool" ? first?.name ?? "" : "",
              argument: kind === "tool" ? first?.arguments[0] ?? "" : "",
            });
          }}
        >
          <option value="chat">{t("settings.targetChat")}</option>
          <option value="harness" disabled={!harness}>
            {harness ? t("settings.targetHarness") : t("settings.targetHarnessMissing")}
          </option>
          {others.map((p) => (
            <option key={`plugin:${p.code}`} value={`plugin:${p.code}`}>{t("settings.targetEvent", { code: p.code })}</option>
          ))}
          {others.filter((p) => p.tools.length > 0).map((p) => (
            <option key={`tool:${p.code}`} value={`tool:${p.code}`}>{t("settings.targetTool", { code: p.code })}</option>
          ))}
        </select>
      </label>
      {target.kind === "chat" && showChatModel ? (
        <label className="pb-field">
          <span>{t("settings.chatModel")}</span>
          <select className="pb-input" value={target.chat_model} onChange={(e) => onChange({ chat_model: e.target.value })}>
            <option value="">{t("settings.chatModelAuto")}</option>
            {llms.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </label>
      ) : null}
      {target.kind === "harness" ? (
        <label className="pb-field">
          <span>{t("settings.agent")}</span>
          <input className="pb-input" list="pb-agents" value={target.agent} onChange={(e) => onChange({ agent: e.target.value.trim() })} />
          <datalist id="pb-agents">{AGENTS.map((a) => <option key={a} value={a} />)}</datalist>
        </label>
      ) : null}
      {target.kind === "tool" && chosen ? (
        <>
          <label className="pb-field">
            <span>{t("settings.tool")}</span>
            <select
              className="pb-input"
              value={target.tool}
              onChange={(e) => {
                const next = chosen.tools.find((x) => x.name === e.target.value);
                onChange({ tool: e.target.value, argument: next?.arguments[0] ?? "" });
              }}
            >
              {chosen.tools.map((x) => <option key={x.name} value={x.name} title={x.description}>{x.name}</option>)}
            </select>
          </label>
          <label className="pb-field">
            <span>{t("settings.argument")}</span>
            <select className="pb-input" value={target.argument} onChange={(e) => onChange({ argument: e.target.value })}>
              {(tool?.arguments.length ? tool.arguments : ["text"]).map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
          </label>
        </>
      ) : null}
    </div>
  );
}

export function Main() {
  const { t, locale } = usePluginI18n();
  const [config, setConfig] = useState<Config | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [llms, setLlms] = useState<string[]>([]);
  const [microturnModels, setMicroturnModels] = useState<string[]>([]);
  const [microturnReason, setMicroturnReason] = useState<string | null>(null);
  const [plugins, setPlugins] = useState<PluginTarget[]>([]);
  const [harness, setHarness] = useState(false);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(browserVoices);
  const [network, setNetwork] = useState<NetworkVoice[]>([]);
  const [phase, setPhase] = useState<Phase>("off");
  const [saved, setSaved] = useState(true);
  const [takes, setTakes] = useState<string[] | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [overview, setOverview] = useState<Overview>({ counters: [], loading: true });
  const [stats, setStats] = useState<Network>({ models: null, serving: null, inFlight: null, machines: null });
  const [tab, setTab] = useState<"routines" | "listen" | "target" | "voice" | "microturn">("routines");
  const [open, setOpen] = useState<string | null>(null);
  const configRef = useRef<Config | null>(null);
  configRef.current = config;
  const channel = useRef<ReturnType<typeof openChannel> | null>(null);

  useEffect(() => {
    rpc<{ config?: Config; error?: string }>("config").then(
      (reply) => (reply.config ? setConfig(reply.config) : setError(reply.error ?? "")),
      (e) => setError(e instanceof Error ? e.message : String(e)),
    );
    rpc<{ plugins?: PluginTarget[]; harness?: boolean }>("targets").then(
      (reply) => {
        setPlugins(reply.plugins ?? []);
        setHarness(!!reply.harness);
      },
      () => {},
    );
    audioModels().then(setModels, (e) => setError(e instanceof Error ? e.message : String(e)));
    chatModels().then(setLlms, () => {});
    const engine = engineAvailability();
    setMicroturnReason(engine.available ? null : engine.reason ?? "engineUnavailable");
    if (engine.available) {
      engineModels("basalt").then(setMicroturnModels, () => setMicroturnReason("engineUnavailable"));
    }
    networkVoices().then(setNetwork, () => {});
    channel.current = openChannel((message) => {
      if (message.type === "phase") setPhase(message.phase);
    });
    channel.current.post({ type: "phase?" });
    const onVoices = () => setVoices(browserVoices());
    if (typeof speechSynthesis !== "undefined") speechSynthesis.addEventListener("voiceschanged", onVoices);
    // the network at a glance, refreshed while the screen is open
    const refresh = () => {
      rpc<Overview>("overview").then(setOverview, () => {});
      readNetwork().then(setStats, () => {});
    };
    refresh();
    const timer = window.setInterval(refresh, REFRESH_MS);
    return () => {
      window.clearInterval(timer);
      channel.current?.close();
      if (typeof speechSynthesis !== "undefined") speechSynthesis.removeEventListener("voiceschanged", onVoices);
    };
  }, []);

  useScreenReady(config !== null || error !== "");

  const change = (patch: Partial<Config>) => {
    setConfig((current) => (current ? { ...current, ...patch } : current));
    setSaved(false);
  };
  const changeTarget = (patch: Partial<Target>) => {
    setConfig((current) => (current ? { ...current, target: { ...current.target, ...patch } } : current));
    setSaved(false);
  };
  const changeRoutine = (id: string, update: (r: Routine) => Routine) => {
    setConfig((current) =>
      current ? { ...current, routines: (current.routines ?? []).map((r) => (r.id === id ? update(r) : r)) } : current,
    );
    setSaved(false);
  };

  const save = useCallback(async (next?: Config) => {
    const value = next ?? configRef.current;
    if (!value) return;
    const reply = await rpc<{ config?: Config; error?: string }>("config", { config: value });
    if (reply.error || !reply.config) return setError(reply.error ?? "");
    setConfig(reply.config);
    setSaved(true);
    channel.current?.post({ type: "config-changed" });
  }, []);

  /** Records the wake word three times and keeps how Whisper spelled each take. */
  const enroll = async () => {
    if (!config?.model || config.wake_words.length === 0) return;
    const heard: string[] = [];
    setTakes(heard);
    channel.current?.post({ type: "enrolling", active: true });
    try {
      for (let take = 0; take < TAKES; take += 1) {
        setNote(t("settings.sayTake", { n: take + 1, of: TAKES, word: config.wake_words[0] }));
        const samples = await recordTake(config.sensitivity);
        const reply = await transcribe(encodeWav(samples), config.model, config.language);
        heard.push(reply.text.trim());
        setTakes([...heard]);
      }
      const variants = Array.from(new Set([...config.variants, ...variantsFrom(heard, config.wake_words)]));
      const next = { ...config, variants };
      setConfig(next);
      await save(next);
      setNote(t("settings.enrolled"));
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      channel.current?.post({ type: "enrolling", active: false });
    }
  };

  const testVoice = () => {
    if (!config) return;
    say(t("settings.voiceSample", { word: config.wake_words[0] ?? "Jarvis" }), {
      voice: config.voice,
      rate: config.rate,
      lang: config.language || locale || "en",
      synthesize: networkSynthesize(),
    });
  };

  if (!assistantSupported()) {
    return (
      <div className="pb-page pb-hud">
        <Card title={t("settings.title")} subtitle={t("settings.needsHost")}>
          <span />
        </Card>
      </div>
    );
  }
  if (!config) return error ? <p className="pb-error">{error}</p> : null;

  const routines = config.routines ?? [];
  const word = config.wake_words[0] ?? "Jarvis";
  const lang = (config.language || locale || "").toLowerCase().split("-")[0];
  const shownVoices = voices.filter((v) => !lang || v.lang.toLowerCase().startsWith(lang));
  const shownNetwork = network.filter((v) => !lang || v.lang.toLowerCase().startsWith(lang) || v.id === config.voice);
  const counterLabel = (c: Counter) => t(`home.what.${c.what}`, { code: c.code });

  return (
    <div className="pb-page pb-hud">
      <div className="pb-grid-bg" aria-hidden />

      {/* ── the reactor and the greeting ─────────────────────────────── */}
      <section className="pb-hero">
        <div className={`pb-reactor pb-reactor-${phase}`} aria-hidden>
          <i className="pb-ring pb-ring-ticks" />
          <i className="pb-ring pb-ring-segments" />
          <i className="pb-ring pb-ring-inner" />
          <i className="pb-core">
            <b /><b /><b /><b /><b />
          </i>
        </div>
        <div className="pb-hello">
          <p className="pb-hello-1">{greeting(t)}</p>
          <p className="pb-hello-2">{t("home.help")}</p>
          <div className="pb-chips">
            <span className={`pb-chip pb-chip-${phase}`}>● {t(`phase.${phase}`)}</span>
            <span className="pb-chip">{t("home.wake", { word })}</span>
            {config.model ? <span className="pb-chip">{config.model}</span> : <span className="pb-chip pb-chip-error">{t("settings.noModel")}</span>}
          </div>
        </div>
      </section>

      {error ? <p className="pb-error">{error}</p> : null}

      {/* ── the network at a glance ──────────────────────────────────── */}
      <h2 className="pb-section">{t("home.system")}</h2>
      <div className="pb-stats">
        <Stat value={stats.serving} label={t("home.models")} hint={stats.models != null ? t("home.modelsOf", { count: stats.models }) : undefined} />
        <Stat value={stats.inFlight} label={t("home.inFlight")} hint={stats.machines != null ? t("home.machines", { count: stats.machines }) : undefined} />
        <Stat value={overview.running} label={t("home.plugins")} hint={overview.plugins != null ? t("home.pluginsOf", { count: overview.plugins }) : undefined} />
        {overview.counters.map((c) => (
          <Stat key={c.code} value={c.count} label={counterLabel(c)} hint={c.code} />
        ))}
      </div>

      {/* ── tabs ─────────────────────────────────────────────────────── */}
      <nav className="pb-tabs">
        {(["routines", "listen", "target", "voice", "microturn"] as const).map((id) => (
          <button key={id} type="button" className={tab === id ? "pb-tab pb-tab-on" : "pb-tab"} onClick={() => setTab(id)}>
            {t(`home.tab.${id}`)}
          </button>
        ))}
      </nav>

      {tab === "routines" ? (
        <Card
          title={t("routines.title")}
          subtitle={t("routines.subtitle", { word })}
          action={
            <button
              type="button"
              className="pb-btn"
              onClick={() => {
                const routine = newRoutine(t("routines.sample"));
                change({ routines: [...routines, routine] });
                setOpen(routine.id);
              }}
            >
              + {t("routines.add")}
            </button>
          }
        >
          {routines.length === 0 ? <p className="pb-sub">{t("routines.empty", { word })}</p> : null}
          <div className="pb-routines">
            {routines.map((routine) => {
              const expanded = open === routine.id;
              return (
                <div key={routine.id} className={`pb-routine${routine.enabled ? "" : " pb-routine-off"}`}>
                  <button type="button" className="pb-routine-head" onClick={() => setOpen(expanded ? null : routine.id)}>
                    <span className="pb-routine-name">{routine.name || routine.phrases[0]}</span>
                    <span className="pb-routine-said">“{word}, {routine.phrases[0] ?? ""}”</span>
                    <span className="pb-routine-steps">
                      {routine.steps.map((s, i) => (
                        <span key={i} className="pb-tag">
                          {s.target.kind === "chat" ? t("routines.toChat") : s.target.kind === "harness" ? `harness · ${s.target.agent}` : s.target.code}
                        </span>
                      ))}
                    </span>
                    <span className="pb-caret">{expanded ? "▴" : "▾"}</span>
                  </button>
                  {expanded ? (
                    <div className="pb-form">
                      <div className="pb-grid">
                        <label className="pb-field">
                          <span>{t("routines.name")}</span>
                          <input className="pb-input" value={routine.name} onChange={(e) => changeRoutine(routine.id, (r) => ({ ...r, name: e.target.value }))} />
                        </label>
                        <label className="pb-field">
                          <span>{t("routines.phrases")}</span>
                          <input
                            className="pb-input"
                            value={routine.phrases.join(", ")}
                            placeholder={t("routines.sample")}
                            onChange={(e) =>
                              changeRoutine(routine.id, (r) => ({ ...r, phrases: e.target.value.split(",").map((w) => w.trim()).filter(Boolean) }))
                            }
                          />
                          <small>{t("routines.phrasesHint")}</small>
                        </label>
                      </div>
                      {routine.steps.map((step, index) => (
                        <div key={index} className="pb-step">
                          <div className="pb-step-head">
                            <span className="pb-label">{t("routines.step", { n: index + 1 })}</span>
                            <button
                              type="button"
                              className="pb-btn pb-btn-ghost"
                              onClick={() => changeRoutine(routine.id, (r) => ({ ...r, steps: r.steps.filter((_, i) => i !== index) }))}
                            >
                              {t("routines.removeStep")}
                            </button>
                          </div>
                          <TargetPicker
                            target={step.target}
                            plugins={plugins}
                            harness={harness}
                            llms={llms}
                            showChatModel
                            onChange={(patch) =>
                              changeRoutine(routine.id, (r) => ({
                                ...r,
                                steps: r.steps.map((s, i) => (i === index ? { ...s, target: { ...s.target, ...patch } } : s)),
                              }))
                            }
                          />
                          <label className="pb-field">
                            <span>{t("routines.text")}</span>
                            <textarea
                              className="pb-input pb-textarea"
                              rows={2}
                              value={step.text}
                              placeholder={t("routines.textPlaceholder")}
                              onChange={(e) =>
                                changeRoutine(routine.id, (r) => ({
                                  ...r,
                                  steps: r.steps.map((s, i) => (i === index ? { ...s, text: e.target.value } : s)),
                                }))
                              }
                            />
                            <small>{t("routines.textHint", { text: "{text}" })}</small>
                          </label>
                        </div>
                      ))}
                      <div className="pb-row">
                        <button
                          type="button"
                          className="pb-btn"
                          disabled={routine.steps.length >= 8}
                          onClick={() =>
                            changeRoutine(routine.id, (r) => ({
                              ...r,
                              steps: [...r.steps, { target: { ...config.target }, text: "" }],
                            }))
                          }
                        >
                          + {t("routines.addStep")}
                        </button>
                      </div>
                      <label className="pb-field">
                        <span>{t("routines.reply")}</span>
                        <input className="pb-input" value={routine.reply} placeholder={t("routines.replyPlaceholder")} onChange={(e) => changeRoutine(routine.id, (r) => ({ ...r, reply: e.target.value }))} />
                      </label>
                      <div className="pb-row">
                        <label className="pb-check">
                          <input type="checkbox" checked={routine.enabled} onChange={(e) => changeRoutine(routine.id, (r) => ({ ...r, enabled: e.target.checked }))} />
                          <span>{t("routines.enabled")}</span>
                        </label>
                        <button
                          type="button"
                          className="pb-btn pb-btn-danger"
                          onClick={() => change({ routines: routines.filter((r) => r.id !== routine.id) })}
                        >
                          {t("routines.remove")}
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </Card>
      ) : null}

      {tab === "listen" ? (
        <Card title={t("settings.listenTitle")} subtitle={t("settings.listenSubtitle")}>
          <div className="pb-form">
            <label className="pb-check">
              <input type="checkbox" checked={config.enabled} onChange={(e) => change({ enabled: e.target.checked })} />
              <span>{t("settings.enabled")}</span>
            </label>
            <label className="pb-field">
              <span>{t("settings.wakeWords")}</span>
              <input
                className="pb-input"
                value={config.wake_words.join(", ")}
                placeholder="Jarvis"
                onChange={(e) => change({ wake_words: e.target.value.split(",").map((w) => w.trim()).filter(Boolean) })}
              />
              <small>{t("settings.wakeWordsHint")}</small>
            </label>
            <div className="pb-field">
              <span>{t("settings.enrollTitle")}</span>
              <small>{t("settings.enrollHint")}</small>
              <div className="pb-row">
                <button type="button" className="pb-btn" disabled={!config.model || config.wake_words.length === 0} onClick={() => void enroll()}>
                  {t("settings.enroll")}
                </button>
                {config.variants.length > 0 ? (
                  <button type="button" className="pb-btn pb-btn-ghost" onClick={() => change({ variants: [] })}>
                    {t("settings.clearVariants")}
                  </button>
                ) : null}
              </div>
              {note ? <p className="pb-sub">{note}</p> : null}
              {takes && takes.length > 0 ? <ul className="pb-list">{takes.map((take, i) => <li key={i}>“{take}”</li>)}</ul> : null}
              {config.variants.length > 0 ? <div className="pb-row">{config.variants.map((v) => <span key={v} className="pb-tag">{v}</span>)}</div> : null}
            </div>
            <div className="pb-grid">
              <label className="pb-field">
                <span>{t("settings.model")}</span>
                <select className="pb-input" value={config.model} onChange={(e) => change({ model: e.target.value })}>
                  <option value="">{models.length ? t("settings.pickModel") : t("settings.noModel")}</option>
                  {models.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </label>
              <label className="pb-field">
                <span>{t("settings.language")}</span>
                <input className="pb-input" value={config.language} placeholder="pt" onChange={(e) => change({ language: e.target.value.trim() })} />
              </label>
              <label className="pb-field">
                <span>{t("settings.sensitivity", { value: Math.round(config.sensitivity * 100) })}</span>
                <input type="range" min={0} max={1} step={0.05} value={config.sensitivity} onChange={(e) => change({ sensitivity: Number(e.target.value) })} />
              </label>
              <label className="pb-field">
                <span>{t("settings.silence")}</span>
                <input className="pb-input" type="number" min={400} max={5000} step={100} value={config.silence_ms} onChange={(e) => change({ silence_ms: Number(e.target.value) })} />
              </label>
            </div>
          </div>
        </Card>
      ) : null}

      {tab === "microturn" ? (
        <Card title={t("microturn.title")} subtitle={t("microturn.subtitle")}>
          <div className="pb-form">
            {microturnReason ? <p className="pb-error">{t(`microturn.reason.${microturnReason}`)}</p> : null}
            <label className="pb-check">
              <input
                type="checkbox"
                checked={config.microturn_enabled}
                disabled={microturnReason !== null}
                onChange={(e) => change({ microturn_enabled: e.target.checked })}
              />
              <span>{t("microturn.enabled")}</span>
            </label>
            <div className="pb-grid">
              <label className="pb-field">
                <span>{t("microturn.model")}</span>
                <input
                  className="pb-input"
                  list="pb-microturn-models"
                  value={config.microturn_model}
                  placeholder="Qwen4-35B-A3B"
                  onChange={(e) => change({ microturn_model: e.target.value.trim() })}
                  disabled={microturnReason !== null}
                />
                <datalist id="pb-microturn-models">{microturnModels.map((model) => <option key={model} value={model} />)}</datalist>
                <small>{t("microturn.modelHint")}</small>
              </label>
              <label className="pb-field">
                <span>{t("microturn.tick", { value: config.microturn_tick_s.toFixed(1) })}</span>
                <input type="range" min={0.2} max={3} step={0.1} value={config.microturn_tick_s} onChange={(e) => change({ microturn_tick_s: Number(e.target.value) })} />
              </label>
              <label className="pb-field">
                <span>{t("microturn.threshold", { value: config.microturn_listen_threshold.toFixed(2) })}</span>
                <input type="range" min={0} max={1} step={0.05} value={config.microturn_listen_threshold} onChange={(e) => change({ microturn_listen_threshold: Number(e.target.value) })} />
              </label>
              <label className="pb-field">
                <span>{t("microturn.words")}</span>
                <input className="pb-input" type="number" min={1} max={12} value={config.microturn_max_words} onChange={(e) => change({ microturn_max_words: Number(e.target.value) })} />
              </label>
            </div>
            <small className="pb-sub">{t("microturn.privacy")}</small>
          </div>
        </Card>
      ) : null}

      {tab === "target" ? (
        <Card title={t("settings.targetTitle")} subtitle={t("settings.targetSubtitle")}>
          <div className="pb-form">
            <TargetPicker
              target={config.target}
              plugins={plugins}
              harness={harness}
              llms={llms}
              showChatModel={hostVersion() < 14}
              onChange={changeTarget}
            />
            <small className="pb-sub">{t(`settings.targetHint.${config.target.kind}`, { type: "jarvis.command" })}</small>
          </div>
        </Card>
      ) : null}

      {tab === "voice" ? (
        <Card title={t("settings.voiceTitle")} subtitle={t("settings.voiceSubtitle")}>
          <div className="pb-form">
            <label className="pb-check">
              <input type="checkbox" checked={config.speak} onChange={(e) => change({ speak: e.target.checked })} />
              <span>{t("settings.speak")}</span>
            </label>
            <div className="pb-grid">
              <label className="pb-field">
                <span>{t("settings.voice")}</span>
                <select className="pb-input" value={config.voice} onChange={(e) => change({ voice: e.target.value })}>
                  <option value="">{t("settings.voiceAuto")}</option>
                  {shownNetwork.length > 0 ? (
                    <optgroup label={t("settings.voiceNetwork")}>
                      {shownNetwork.map((v) => <option key={v.id} value={v.id}>{`${v.name} (${v.lang}, ${v.engine})`}</option>)}
                    </optgroup>
                  ) : null}
                  <optgroup label={t("settings.voiceBrowser")}>
                    {shownVoices.map((v) => <option key={v.voiceURI} value={v.voiceURI}>{`${v.name} (${v.lang})`}</option>)}
                  </optgroup>
                </select>
                <small>{t("settings.voiceHint")}</small>
              </label>
              <label className="pb-field">
                <span>{t("settings.rate", { value: config.rate.toFixed(2) })}</span>
                <input type="range" min={0.5} max={2} step={0.05} value={config.rate} onChange={(e) => change({ rate: Number(e.target.value) })} />
              </label>
            </div>
            <div className="pb-row">
              <button type="button" className="pb-btn" onClick={testVoice}>{t("settings.testVoice")}</button>
            </div>
            <h3 className="pb-label">{t("settings.conversationTitle")}</h3>
            <label className="pb-check">
              <input type="checkbox" checked={config.brief} onChange={(e) => change({ brief: e.target.checked })} />
              <span>{t("settings.brief")}</span>
            </label>
            <small className="pb-sub">{t("settings.briefHint")}</small>
            <label className="pb-field">
              <span>{t("settings.instructions")}</span>
              <textarea
                className="pb-input pb-textarea"
                rows={3}
                maxLength={1000}
                value={config.instructions}
                placeholder={t("say.brief")}
                onChange={(e) => change({ instructions: e.target.value })}
              />
              <small>{t("settings.instructionsHint")}</small>
            </label>
            <label className="pb-field">
              <span>{t("settings.followUp", { value: config.follow_up_s })}</span>
              <input type="range" min={0} max={30} step={1} value={config.follow_up_s} onChange={(e) => change({ follow_up_s: Number(e.target.value) })} />
              <small>{t("settings.followUpHint")}</small>
            </label>
          </div>
        </Card>
      ) : null}

      <div className="pb-savebar">
        <button type="button" className="pb-btn pb-btn-primary" disabled={saved} onClick={() => void save()}>
          {t("settings.save")}
        </button>
        <small className="pb-sub">{saved ? t("settings.saved") : t("home.unsaved")}</small>
        <small className="pb-sub pb-privacy">{t("settings.privacy")}</small>
      </div>
    </div>
  );
}
