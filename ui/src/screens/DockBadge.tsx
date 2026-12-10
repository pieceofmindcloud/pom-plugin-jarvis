/**
 * The assistant beside the dock (`shell.dock`, host SDK 14): nothing while it
 * waits for the wake word; a small pill with the orb and a line while it
 * listens, thinks, speaks or fails. A click stops it.
 */
import { usePluginI18n, usePomContext } from "../host/runtime";
import { awake, cancel, readLevel, useEngine } from "./engine";
import { MiniOrb } from "./MiniOrb";

export function DockBadge() {
  const { t, locale } = usePluginI18n();
  const { locale: pomLocale } = usePomContext();
  const engine = useEngine(t, locale || pomLocale);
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
        <span className="pb-dock-orb">
          <MiniOrb phase={engine.phase} level={readLevel} className="pb-orb-mini" />
        </span>
        <span className="pb-dock-line">{line}</span>
      </button>
    </div>
  );
}
