import type { TaskSource, Ticket } from "./source.ts";

export interface Workflow {
  source: TaskSource;
  stateOf(ticket: Ticket): string;
}

export function defineWorkflow(workflow: Workflow): Workflow {
  return workflow;
}
