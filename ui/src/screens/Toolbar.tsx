/**
 * The microphone switch in the POM's top bar, beside the date and time
 * (`shell.toolbar`, host SDK 14). On: listening for the wake word (aqua);
 * a dot pulses while it records, thinks or speaks. Off: paused in this
 * browser. Amber when the speech-to-text model is not served, grey when
 * another tab of the browser holds the microphone.
 */
import { usePluginI18n, usePomContext } from "../host/runtime";
import { available, awake, togglePause, useEngine } from "./engine";

export function MicIcon({ off }: { off: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3"
      />
      {off ? <path stroke="currentColor" strokeWidth="2" strokeLinecap="round" d="M4 4l16 16" /> : null}
    </svg>
  );
}

export function Toolbar() {
  const { t, locale } = usePluginI18n();
  const { locale: pomLocale } = usePomContext();
  const engine = useEngine(t, locale || pomLocale);
  if (!available(engine)) return null;
  const word = engine.config?.wake_words[0] ?? "";
  const tone = engine.paused
    ? "pb-tool-off"
    : !engine.leading
      ? "pb-tool-elsewhere"
      : !engine.modelReady
        ? "pb-tool-warn"
        : "pb-tool-on";
  const title = engine.paused
    ? t("overlay.resume")
    : !engine.leading
      ? t("toolbar.elsewhere")
      : !engine.modelReady
        ? t("overlay.noModel")
        : t("overlay.idle", { word });
  return (
    <span className="pb-toolbar">
      <button
        type="button"
        className={`pb-tool ${tone}`}
        onClick={togglePause}
        title={title}
        aria-label={engine.paused ? t("overlay.resume") : t("overlay.pause")}
        aria-pressed={!engine.paused}
      >
        <MicIcon off={engine.paused} />
        {awake(engine.phase) && !engine.paused ? <span className={`pb-tool-dot pb-tool-dot-${engine.phase}`} /> : null}
      </button>
    </span>
  );
}
