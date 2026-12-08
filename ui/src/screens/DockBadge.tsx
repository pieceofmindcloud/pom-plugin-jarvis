/**
 * The assistant beside the dock (`shell.dock`, host SDK 14): nothing while it
 * waits for the wake word; a small pill with the waves and a line while it
 * listens, thinks, speaks or fails. A click stops it.
 */
import { useMemo } from "react";
import { usePluginI18n, usePomContext } from "../host/runtime";
import { awake, cancel, readLevel, useEngine } from "./engine";
import { Waves } from "./Waves";

export function DockBadge() {
  const { t, locale } = usePluginI18n();
  const { locale: pomLocale } = usePomContext();
  const engine = useEngine(t, locale || pomLocale);
  const reducedMotion = useMemo(
    () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches,
    [],
  );
  if (!awake(engine.phase) || engine.paused) return null;
  const line =
    engine.phase === "error"
      ? engine.detail
      : engine.text || engine.detail || t(`phase.${engine.phase}`);
  return (
    <div className="pb-dock">
      <button
        type="button"
        className={`pb-dock-pill pb-dock-${engine.phase}`}
        onClick={cancel}
        title={`${line}\n${t("overlay.stopHint")}`}
        aria-label={t("overlay.stopHint")}
      >
        <span className="pb-dock-waves">
          <Waves phase={engine.phase} level={readLevel} reducedMotion={reducedMotion} />
        </span>
        <span className="pb-dock-line">{line}</span>
      </button>
    </div>
  );
}
