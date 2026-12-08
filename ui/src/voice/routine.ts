/**
 * Routines: a spoken phrase ("bom dia") that runs steps of its own instead of
 * sending the command to the default target. Each step is a text for one
 * target: the Chat, an agent of the Harness, another plugin's event or tool.
 * `{text}` in a step's text is what was said after the phrase ("bom dia,
 * lembre da reunião" gives "lembre da reunião").
 */
import type { Target } from "./assistant";
import { editDistance, normalize, tolerance } from "./wake";

export type RoutineStep = { target: Target; text: string };

export type Routine = {
  id: string;
  name: string;
  enabled: boolean;
  /** Any of these, said as the command (after the wake word), runs it. */
  phrases: string[];
  /** Said when the steps were sent; empty says a default line. */
  reply: string;
  steps: RoutineStep[];
};

export type RoutineMatch = { routine: Routine; rest: string };

/**
 * The routine a command runs: the command starts with one of its phrases,
 * give or take a misheard letter (the same tolerance as the wake word).
 */
export function matchRoutine(command: string, routines: Routine[], sensitivity = 0.5): RoutineMatch | null {
  const heard = normalize(command).split(" ").filter(Boolean);
  const original = command.trim().split(/\s+/);
  let best: { match: RoutineMatch; size: number } | null = null;
  for (const routine of routines) {
    if (!routine.enabled || routine.steps.length === 0) continue;
    for (const phrase of routine.phrases) {
      const words = normalize(phrase).split(" ").filter(Boolean);
      if (words.length === 0 || heard.length < words.length) continue;
      const said = heard.slice(0, words.length).join(" ");
      const wanted = words.join(" ");
      if (editDistance(said, wanted) > tolerance(wanted.length, sensitivity)) continue;
      if (best && best.size >= words.length) continue;
      // the rest keeps its original wording, without the punctuation after the phrase
      const rest = original.slice(words.length).join(" ").replace(/^[\s,.;:!?-]+/, "").trim();
      best = { match: { routine, rest }, size: words.length };
    }
  }
  return best?.match ?? null;
}

/** A step's text with `{text}` filled; a step with no text sends what was said. */
export function stepText(step: RoutineStep, rest: string): string {
  const template = step.text.trim();
  if (!template) return rest;
  return template.replace(/\{text\}/g, rest).trim();
}

export function newRoutine(name: string): Routine {
  return {
    id: `r${Date.now().toString(36)}`,
    name,
    enabled: true,
    phrases: [name.toLowerCase()],
    reply: "",
    steps: [{ target: { kind: "chat", code: "", tool: "", argument: "", agent: "pi", chat_model: "" }, text: "" }],
  };
}
