/**
 * The assistant's settings: the wake words and the personal enrollment, the
 * speech-to-text model, where a command goes (the Chat, the Harness, another
 * plugin's event or tool) and the voice it answers with. The listening itself
 * is the overlay's (`Overlay.tsx`), on every screen; saving tells it through
 * the channel, and it reports its phase back for the badge here.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  hostVersion,
  assistantSupported,
  audioModels,
  chatModels,
  networkSynthesize,
  networkVoices,
  rpc,
  transcribe,
  ui,
  usePluginI18n,
  type NetworkVoice,
} from "../host/runtime";
import { useScreenReady } from "../host/ready";
import { encodeWav } from "../voice/audio";
import type { Config, Target } from "../voice/assistant";
import { openChannel, type Phase } from "../voice/channel";
import { recordTake } from "../voice/listener";
import { browserVoices, say } from "../voice/speak";
import { variantsFrom } from "../voice/wake";

type PluginTarget = {
  code: string;
  running: boolean;
  tools: Array<{ name: string; description: string; arguments: string[] }>;
};

const TAKES = 3;
const AGENTS = ["pi", "claude", "codex", "goose", "opencode"];

const PHASE_TONE: Record<Phase, "neutral" | "aqua" | "amber" | "iris" | "rose" | "lime"> = {
  off: "neutral",
  idle: "aqua",
  listening: "iris",
  thinking: "amber",
  speaking: "lime",
  error: "rose",
};

export function Main() {
  const { t, locale } = usePluginI18n();
  const { PageHeader, Panel, PanelHeader, Button, Badge } = ui();
  const [config, setConfig] = useState<Config | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [llms, setLlms] = useState<string[]>([]);
  const [plugins, setPlugins] = useState<PluginTarget[]>([]);
  const [harness, setHarness] = useState(false);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(browserVoices);
  const [network, setNetwork] = useState<NetworkVoice[]>([]);
  const [phase, setPhase] = useState<Phase>("off");
  const [saved, setSaved] = useState(true);
  const [takes, setTakes] = useState<string[] | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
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
    networkVoices().then(setNetwork, () => {});
    channel.current = openChannel((message) => {
      if (message.type === "phase") setPhase(message.phase);
    });
    channel.current.post({ type: "phase?" });
    const onVoices = () => setVoices(browserVoices());
    if (typeof speechSynthesis !== "undefined") speechSynthesis.addEventListener("voiceschanged", onVoices);
    return () => {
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
      <div className="pb-page">
        <Panel>
          <PanelHeader title={t("settings.title")} subtitle={t("settings.needsHost")} />
        </Panel>
      </div>
    );
  }
  if (!config) return error ? <p className="pb-error">{error}</p> : null;

  const chosen = plugins.find((p) => p.code === config.target.code);
  const tool = chosen?.tools.find((x) => x.name === config.target.tool);
  const targetValue = config.target.kind === "chat" || config.target.kind === "harness" ? config.target.kind : `${config.target.kind}:${config.target.code}`;
  const others = plugins.filter((p) => p.code !== "harness");
  const lang = (config.language || locale || "").toLowerCase().split("-")[0];
  const shownVoices = voices.filter((v) => !lang || v.lang.toLowerCase().startsWith(lang));
  const shownNetwork = network.filter((v) => !lang || v.lang.toLowerCase().startsWith(lang) || v.id === config.voice);

  return (
    <div className="pb-page">
      <PageHeader
        title={t("settings.title")}
        subtitle={t("settings.subtitle")}
        actions={<Badge tone={PHASE_TONE[phase]}>{t(`phase.${phase}`)}</Badge>}
      />

      <Panel>
        <PanelHeader title={t("settings.listenTitle")} subtitle={t("settings.listenSubtitle")} />
        <div className="pb-form">
          {error ? <p className="pb-error">{error}</p> : null}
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
              <Button size="sm" disabled={!config.model || config.wake_words.length === 0} onClick={() => void enroll()}>
                {t("settings.enroll")}
              </Button>
              {config.variants.length > 0 ? (
                <Button size="sm" variant="ghost" onClick={() => change({ variants: [] })}>
                  {t("settings.clearVariants")}
                </Button>
              ) : null}
            </div>
            {note ? <p className="pb-note">{note}</p> : null}
            {takes && takes.length > 0 ? (
              <ul className="pb-list">{takes.map((take, i) => <li key={i}>“{take}”</li>)}</ul>
            ) : null}
            {config.variants.length > 0 ? (
              <div className="pb-row">{config.variants.map((v) => <Badge key={v} tone="iris">{v}</Badge>)}</div>
            ) : null}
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
      </Panel>

      <Panel>
        <PanelHeader title={t("settings.targetTitle")} subtitle={t("settings.targetSubtitle")} />
        <div className="pb-form">
          <div className="pb-grid">
            <label className="pb-field">
              <span>{t("settings.target")}</span>
              <select
                className="pb-input"
                value={targetValue}
                onChange={(e) => {
                  const [kind, code = ""] = e.target.value.split(":");
                  const first = plugins.find((p) => p.code === code)?.tools[0];
                  changeTarget({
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

            {/* from host 14 the turn goes to the Chat itself, with its own model */}
            {config.target.kind === "chat" && hostVersion() < 14 ? (
              <label className="pb-field">
                <span>{t("settings.chatModel")}</span>
                <select className="pb-input" value={config.target.chat_model} onChange={(e) => changeTarget({ chat_model: e.target.value })}>
                  <option value="">{t("settings.chatModelAuto")}</option>
                  {llms.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </label>
            ) : null}

            {config.target.kind === "harness" ? (
              <label className="pb-field">
                <span>{t("settings.agent")}</span>
                <input className="pb-input" list="pb-agents" value={config.target.agent} onChange={(e) => changeTarget({ agent: e.target.value.trim() })} />
                <datalist id="pb-agents">{AGENTS.map((a) => <option key={a} value={a} />)}</datalist>
              </label>
            ) : null}

            {config.target.kind === "tool" && chosen ? (
              <>
                <label className="pb-field">
                  <span>{t("settings.tool")}</span>
                  <select
                    className="pb-input"
                    value={config.target.tool}
                    onChange={(e) => {
                      const next = chosen.tools.find((x) => x.name === e.target.value);
                      changeTarget({ tool: e.target.value, argument: next?.arguments[0] ?? "" });
                    }}
                  >
                    {chosen.tools.map((x) => <option key={x.name} value={x.name} title={x.description}>{x.name}</option>)}
                  </select>
                </label>
                <label className="pb-field">
                  <span>{t("settings.argument")}</span>
                  <select className="pb-input" value={config.target.argument} onChange={(e) => changeTarget({ argument: e.target.value })}>
                    {(tool?.arguments.length ? tool.arguments : ["text"]).map((a) => <option key={a} value={a}>{a}</option>)}
                  </select>
                </label>
              </>
            ) : null}
          </div>
          <small>{t(`settings.targetHint.${config.target.kind}`, { type: "jarvis.command" })}</small>
        </div>
      </Panel>

      <Panel>
        <PanelHeader title={t("settings.voiceTitle")} subtitle={t("settings.voiceSubtitle")} />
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
                    {shownNetwork.map((v) => (
                      <option key={v.id} value={v.id}>{`${v.name} (${v.lang}, ${v.engine})`}</option>
                    ))}
                  </optgroup>
                ) : null}
                <optgroup label={t("settings.voiceBrowser")}>
                  {shownVoices.map((v) => (
                    <option key={v.voiceURI} value={v.voiceURI}>{`${v.name} (${v.lang})`}</option>
                  ))}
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
            <Button size="sm" onClick={testVoice}>{t("settings.testVoice")}</Button>
          </div>
        </div>
      </Panel>

      <Panel>
        <PanelHeader title={t("settings.conversationTitle")} />
        <div className="pb-form">
          <label className="pb-check">
            <input type="checkbox" checked={config.brief} onChange={(e) => change({ brief: e.target.checked })} />
            <span>{t("settings.brief")}</span>
          </label>
          <small>{t("settings.briefHint")}</small>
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
            <input
              type="range"
              min={0}
              max={30}
              step={1}
              value={config.follow_up_s}
              onChange={(e) => change({ follow_up_s: Number(e.target.value) })}
            />
            <small>{t("settings.followUpHint")}</small>
          </label>
        </div>
      </Panel>

      <div className="pb-row">
        <Button variant="primary" disabled={saved} onClick={() => void save()}>{t("settings.save")}</Button>
        {saved ? <small className="pb-muted">{t("settings.saved")}</small> : null}
      </div>
      <small className="pb-muted">{t("settings.privacy")}</small>
    </div>
  );
}
