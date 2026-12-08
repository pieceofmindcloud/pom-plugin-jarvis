/**
 * What the assistant says while the Chat runs tools (host 15 `onTool`), in
 * place of asking the model to announce each call in text: a small model
 * wrote the announcement and ended its reply there, without the call.
 *
 * A reply may run many calls (list the plugins, open one, list its agents,
 * send, then read the agent four times): only a few are worth a sentence.
 * The setup calls (`pom.*`) and the listings (`list_*`) are never said; each
 * tool is said once per reply; at most `MAX_STEPS` sentences per reply, at
 * least `STEP_GAP_MS` apart.
 */

export const MAX_STEPS = 2;
export const STEP_GAP_MS = 8000;

type Kind = "send" | "read" | "image" | "use";

/** `harness__read_agent` -> plugin `harness`, tool `read_agent`. */
function split(name: string): { plugin: string; tool: string } {
  const at = name.indexOf("__");
  if (at < 0) return { plugin: "", tool: name };
  return { plugin: name.slice(0, at), tool: name.slice(at + 2) };
}

/** What kind of step a call is, or null for one not worth saying. */
export function stepKind(name: string): Kind | null {
  const { plugin, tool } = split(name);
  if (plugin === "pom" || /^(list|get_status|status|health)/.test(tool)) return null;
  if (!plugin) return /image/i.test(tool) ? "image" : null;
  if (/^(read|wait|get|check|show|fetch|search)/.test(tool)) return "read";
  if (/^(send|run|start|create|open|ask|post|write|set|add|deploy)/.test(tool)) return "send";
  return "use";
}

/** Says the steps of one reply: `heard` answers the sentence to say for a call, or null. */
export class StepNarrator {
  private said = new Set<string>();
  private count = 0;
  private lastAt = -Infinity;

  constructor(private readonly t: (key: string, values?: Record<string, unknown>) => string) {}

  heard(name: string, now = Date.now()): string | null {
    const kind = stepKind(name);
    if (!kind || this.said.has(name) || this.count >= MAX_STEPS || now - this.lastAt < STEP_GAP_MS) return null;
    this.said.add(name);
    this.count += 1;
    this.lastAt = now;
    return this.t(`say.step.${kind}`, { plugin: split(name).plugin });
  }
}
