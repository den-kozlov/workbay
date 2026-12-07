import { z } from "zod";

export interface Ticket {
  id: string;
  title: string;
  labels: string[];
  state: "open" | "closed";
}

export interface TrackerSource {
  list(): Promise<Ticket[]> | Ticket[];
}

export interface Workflow {
  source: TrackerSource;
  stateOf(ticket: Ticket): string;
}

const fn = z.custom<(...args: never[]) => unknown>((value) => typeof value === "function", "expected a function");

const workflowSchema = z.object({
  source: z.object({ list: fn }),
  stateOf: fn,
});

export class WorkflowError extends Error {}

/** Throws a WorkflowError naming the path of each wrong field, e.g. `workflow.source.list: expected a function`. */
export function defineWorkflow(workflow: Workflow): Workflow {
  const result = workflowSchema.safeParse(workflow);
  if (!result.success) {
    const lines = result.error.issues.map((issue) => `${["workflow", ...issue.path].join(".")}: ${issue.message}`);
    throw new WorkflowError(lines.join("\n"));
  }
  return workflow;
}

/** A tracker held in memory; pass a function to read the tickets anew on each poll. */
export function memory(tickets: Ticket[] | (() => Ticket[])): TrackerSource {
  return { list: () => (typeof tickets === "function" ? tickets() : tickets) };
}
