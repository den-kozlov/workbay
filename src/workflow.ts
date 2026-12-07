import { z } from "zod";
import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import type { TaskSource, Ticket } from "./source.ts";

export type Role = "planner" | "implementer" | "reviewer" | "merger";

export interface RoleConfig {
  model: string;
  effort?: EffortLevel;
}

export interface Workflow {
  source: TaskSource;
  stateOf(ticket: Ticket): string;
  roles?: Partial<Record<Role, RoleConfig>>;
  /** Prompt templates by step; `{{TICKET}}` stands for the ticket id. */
  prompts?: { implement?: string };
  /** Shell commands run in a new worktree before the agent starts. */
  prepare?: string[];
}

/** The plain-data part of a workflow, which the worker hands to the daemon. */
export type RunConfig = Pick<Workflow, "roles" | "prompts" | "prepare">;

const fn = z.custom<(...args: never[]) => unknown>((value) => typeof value === "function", "expected a function");
const role = z.object({ model: z.string(), effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional() });

const workflowSchema = z.object({
  source: z.object({ list: fn, view: fn }),
  stateOf: fn,
  roles: z.object({ planner: role, implementer: role, reviewer: role, merger: role }).partial().optional(),
  prompts: z.object({ implement: z.string() }).partial().optional(),
  prepare: z.array(z.string()).optional(),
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
