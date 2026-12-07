import { z } from "zod";
import type { TaskSource, Ticket } from "./source.ts";

export interface Workflow {
  source: TaskSource;
  stateOf(ticket: Ticket): string;
}

const fn = z.custom<(...args: never[]) => unknown>((value) => typeof value === "function", "expected a function");

const workflowSchema = z.object({
  source: z.object({ list: fn, view: fn }),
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
