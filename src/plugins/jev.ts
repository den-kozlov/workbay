// The implementer's model by the ticket's complexity, carried over from
// castle-keep. When an implementer starts, the plugin asks Jev (a decision
// model on OpenRouter) whether a cheap model can finish the ticket alone; at
// P(yes) ≥ `easyThreshold` the implementer runs on `cheapModel`. It fails safe:
// no OPENROUTER_API_KEY, a network error or an odd answer keeps the proposed
// model, and the note on the agent row says why.
import type { Plugin } from "../plugin.ts";

/** At or above this P(yes) the implementer runs on the cheap model; conservative, not tuned. */
export const easyThreshold = 0.9;

const jevUrl = "https://openrouter.ai/api/v1/systemone";
const jevModel = "jev-1.13";
const maxBodyChars = 12_000;

/** The question the plugin owns; `project` only goes in front of it. */
export const easyQuestion =
  "Can a cheap, fast coding model finish this task alone on the first try, with the project's tests and builds passing?";

export interface TicketText {
  title: string;
  body: string;
}

/** P(yes) for one ticket. */
export type EasyAsker = (ticket: TicketText) => Promise<number>;

export interface JevOptions {
  /** The model an easy ticket's implementer runs on. */
  cheapModel: string;
  easyThreshold?: number;
  /** What the project is, one or two sentences, put in front of the question. */
  project?: string;
  /** Replaces the question to Jev, for tests. */
  ask?: EasyAsker;
}

export function jev(options: JevOptions): Plugin {
  const threshold = options.easyThreshold ?? easyThreshold;
  return {
    name: "jev",
    async preStart({ role, ticket, proposed }) {
      if (role !== "implementer" || ticket === undefined || proposed.model === options.cheapModel) return undefined;
      const ask = options.ask ?? jevAsker(options.project ?? "");
      if (ask === undefined) return { note: "jev off: no OPENROUTER_API_KEY" };
      let pEasy: number;
      try {
        pEasy = await ask(ticket);
      } catch (error) {
        return { note: `jev failed: ${(error as Error).message.split("\n")[0]}` };
      }
      const note = `P(easy) ${pEasy.toFixed(2)}`;
      return pEasy >= threshold ? { model: options.cheapModel, note } : { note };
    },
  };
}

function jevAsker(project: string): EasyAsker | undefined {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return undefined;
  return async ({ title, body }) => {
    const response = await fetch(jevUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: jevModel,
        state: `Title: ${title}\n\n${body.slice(0, maxBodyChars)}`,
        questions: {
          easy: {
            type: "choice",
            instructions: project ? `${project} ${easyQuestion}` : easyQuestion,
            criteria: {
              yes: "A small, local change with a clear recipe: few files, one layer, no new protocol, schema or cross-step state.",
              no: "Anything larger, subtler or unclear.",
            },
          },
        },
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json = (await response.json()) as { answers?: { easy?: { probabilities?: { yes?: unknown } } } };
    const pEasy = json.answers?.easy?.probabilities?.yes;
    if (typeof pEasy !== "number" || !Number.isFinite(pEasy)) throw new Error("the answer has no P(yes)");
    return pEasy;
  };
}
