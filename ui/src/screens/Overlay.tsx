/**
 * The assistant over every screen (`shell.overlay`, host SDK 12). From host
 * SDK 14 Jarvis lives in the top bar (`Toolbar.tsx`) and beside the dock
 * (`DockBadge.tsx`), and this slot draws nothing; an older POM has neither,
 * so here it draws the microphone mark in the corner and, once awake, the
 * card with the waves. Either way it keeps the shared assistant running
 * (`engine.ts`).
 */
import { useMemo } from "react";
import { hostVersion, usePluginI18n, usePomContext } from "../host/runtime";
import { available, awake, cancel, readLevel, togglePause, useEngine } from "./engine";
import { MicIcon } from "./Toolbar";
import { Waves } from "./Waves";

export function Overlay() {
  const { t, locale } = usePluginI18n();
  const { locale: pomLocale } = usePomContext();
  const engine = useEngine(t, locale || pomLocale);
  const reducedMotion = useMemo(
    () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches,
    [],
  );
  if (hostVersion() >= 14 || !available(engine) || !engine.leading) return null;
  const { phase, detail, text, paused, modelReady } = engine;
  const listening = phase === "idle" || awake(phase);
  const word = engine.config?.wake_words[0] ?? "";

  return (
    <div className="pb-overlay">
      {awake(phase) ? (
        <div className={`pb-assistant pb-assistant-${phase}`} role="status" title={t("overlay.stopHint")} onClick={cancel}>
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
        title={paused ? t("overlay.resume") : !modelReady ? t("overlay.noModel") : t("overlay.idle", { word })}
        aria-label={paused ? t("overlay.resume") : t("overlay.pause")}
        aria-pressed={!paused}
      >
        <MicIcon off={paused} />
      </button>
    </div>
  );
}
