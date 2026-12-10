import en from "../../../i18n/en.json";
import pt from "../../../i18n/pt-BR.json";

/** An explicit Jarvis language overrides the panel locale; the UI itself stays in the panel locale. */
export function voiceLocale(configured?: string, panel?: string): string {
  for (const value of [configured, panel]) {
    const tag = value?.trim().replaceAll("_", "-");
    if (!tag || tag.toLowerCase() === "auto") continue;
    try {
      const [locale] = Intl.getCanonicalLocales(tag);
      if (locale) return locale === "pt" ? "pt-BR" : locale;
    } catch {
      // Invalid input: use the next preference.
    }
  }
  return "en";
}

/** Whisper takes a language code, not a regional locale. */
export function primaryLanguage(locale: string): string {
  return locale.toLowerCase().split("-")[0];
}

/** Stock speech is localized independently of the host's UI translations. */
export function speechMessage(locale: string, key: string, values: Record<string, unknown> = {}): string {
  const catalog: Record<string, string> = primaryLanguage(locale) === "pt" ? pt : en;
  return (catalog[key] ?? key).replace(/\{(\w+)\}/g, (mark, name) =>
    Object.hasOwn(values, name) ? String(values[name]) : mark);
}
