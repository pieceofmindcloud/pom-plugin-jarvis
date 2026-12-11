/**
 * The POM event trace (`POST /api/ui/trace`, POM's `backend/trace.rs`): what
 * the assistant heard, the commands it ran and where each went, with a
 * running count, so a command that ran twice shows in the trace beside the
 * Chat's and the plugins' entries. Batched, sent without waiting; an older
 * POM without the route just drops them.
 */
const FLUSH_MS = 400;
let queue: unknown[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let disabled = false;

/** Which tab of the browser wrote an entry. */
export const traceTab = Math.random().toString(36).slice(2, 8);
const counts = new Map<string, number>();

function flush(): void {
  timer = null;
  const batch = queue.splice(0, 50);
  if (batch.length === 0 || disabled) return;
  void fetch("/api/ui/trace", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(batch),
  })
    .then((response) => {
      if (response.status === 404 || response.status === 405) disabled = true;
    })
    .catch(() => {});
  if (queue.length > 0) timer = setTimeout(flush, FLUSH_MS);
}

/**
 * Records `kind` (`jarvis.heard`, `jarvis.command`, `jarvis.chat_send`, ...)
 * with a summary and the details. Each kind is counted in this tab: the
 * count goes in the summary and the payload.
 */
export function traceJarvis(kind: string, summary: string, payload: Record<string, unknown> = {}): void {
  if (typeof fetch !== "function") return;
  const count = (counts.get(kind) ?? 0) + 1;
  counts.set(kind, count);
  queue.push({
    source: "plugin:jarvis",
    kind,
    summary: `[tab ${traceTab} #${count}] ${summary}`,
    payload: { tab: traceTab, count, ...payload },
  });
  if (timer === null) timer = setTimeout(flush, FLUSH_MS);
}
