/**
 * The assistant's keys, anywhere in the panel: Ctrl+J starts listening now
 * (as a click on the orb, for when the wake word is not heard), Esc stops it.
 *
 * A key pressed inside a frame (a dock window, a plugin's screen) never
 * reaches the panel's window, so the keys are also watched in every frame of
 * the same origin, found when the focus moves into one and on a slow scan
 * (a frame's new page drops the listeners of the old one). A frame of
 * another origin cannot be watched.
 */

export type Shortcut = "listen" | "cancel";

type KeyLike = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

/** Which shortcut a key press is, if any. */
export function shortcutOf(event: KeyLike): Shortcut | null {
  if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey) return "cancel";
  const j = event.code === "KeyJ" || event.key === "j" || event.key === "J";
  if (j && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) return "listen";
  return null;
}

/** How often the frames are looked for again. */
const SCAN_MS = 1500;
/** Marks an event a watcher already took: the same press may pass two watched windows. */
const TAKEN = "__pomJarvisKey";

/**
 * Calls `onKey` for each shortcut pressed in `root` or in any frame of the
 * same origin inside it. `onKey` answers whether it acted: only then the key
 * is kept from the page (the browser's Ctrl+J, a dialog's Esc).
 */
export function watchShortcuts(onKey: (shortcut: Shortcut) => boolean, root: Window = window): () => void {
  const watched = new Set<Window>();
  const handler = (event: KeyboardEvent) => {
    const marked = event as KeyboardEvent & { [TAKEN]?: boolean };
    if (marked[TAKEN] || event.repeat) return;
    const shortcut = shortcutOf(event);
    if (!shortcut) return;
    marked[TAKEN] = true;
    if (!onKey(shortcut)) return;
    event.preventDefault();
    event.stopPropagation();
  };
  const watch = (target: Window) => {
    let doc: Document;
    try {
      doc = target.document;
    } catch {
      return; // another origin
    }
    if (!doc) return;
    const known = (doc as Document & { [TAKEN]?: boolean })[TAKEN];
    if (!known) {
      (doc as Document & { [TAKEN]?: boolean })[TAKEN] = true;
      target.addEventListener("keydown", handler, true);
      target.addEventListener("blur", scan);
      watched.add(target);
    }
    for (const frame of Array.from(doc.querySelectorAll("iframe"))) {
      const inner = frame.contentWindow;
      if (inner) watch(inner);
    }
  };
  function scan() {
    // a moment later: the frame takes the focus right after the blur
    setTimeout(() => watch(root), 0);
  }
  watch(root);
  const timer = setInterval(() => watch(root), SCAN_MS);
  return () => {
    clearInterval(timer);
    for (const target of watched) {
      try {
        target.removeEventListener("keydown", handler, true);
        target.removeEventListener("blur", scan);
        delete (target.document as Document & { [TAKEN]?: boolean })[TAKEN];
      } catch {
        // the frame is gone
      }
    }
    watched.clear();
  };
}
