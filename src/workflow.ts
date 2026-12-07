import { z } from "zod";
import type { TaskSource, Ticket } from "./source.ts";

/** A button of a stage. With `to` it moves the ticket to that stage; `kind` and the rest describe a session (#28). */
export interface Action {
  label?: string;
  to?: string;
  kind?: "pty" | "sdk";
  command?: string;
  prompt?: string;
  model?: string;
  cwd?: string;
}

/** What the workflow's hooks get: the ticket and the tracker's write primitives. */
export interface StageContext {
  ticket: Ticket;
  source: TaskSource;
}

export interface Stage {
  actions?: Record<string, Action>;
  /** Called once each time a ticket enters the stage, by a Workbay action or by a change the poll finds. */
  onEnter?(context: StageContext): unknown;
  on?: Record<string, (context: StageContext & { event: unknown }) => unknown>;
  /** A reason for the ticket to be in the inbox, or undefined. */
  inbox?(ticket: Ticket): string | undefined;
  display?: { label?: string; color?: string };
}

export interface Workflow {
  source: TaskSource;
  stateOf(ticket: Ticket): string;
  stages?: Record<string, Stage>;
  /** Moves the ticket to the stage `to` with the tracker's primitives. */
  transition?(context: StageContext & { to: string }): unknown;
}

/** The serializable part of a stage that the daemon and the page see. */
export interface StageView {
  actions: { id: string; label: string; to?: string }[];
  display?: { label?: string; color?: string };
}

const fn = z.custom<(...args: never[]) => unknown>((value) => typeof value === "function", "expected a function");

const actionSchema = z.strictObject({
  label: z.string().optional(),
  to: z.string().optional(),
  kind: z.enum(["pty", "sdk"]).optional(),
  command: z.string().optional(),
  prompt: z.string().optional(),
  model: z.string().optional(),
  cwd: z.string().optional(),
});

const stageSchema = z.strictObject({
  actions: z.record(z.string(), actionSchema).optional(),
  onEnter: fn.optional(),
  on: z.record(z.string(), fn).optional(),
  inbox: fn.optional(),
  display: z.strictObject({ label: z.string().optional(), color: z.string().optional() }).optional(),
});

const workflowSchema = z
  .object({
    source: z.object({ list: fn, view: fn }),
    stateOf: fn,
    stages: z.record(z.string(), stageSchema).optional(),
    transition: fn.optional(),
  })
  .superRefine((workflow, context) => {
    if (workflow.transition !== undefined) return;
    for (const [stage, { actions = {} }] of Object.entries(workflow.stages ?? {})) {
      for (const [id, action] of Object.entries(actions)) {
        if (action.to === undefined) continue;
        context.addIssue({ code: "custom", path: ["stages", stage, "actions", id, "to"], message: "needs workflow.transition" });
      }
    }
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

export function stageViews(workflow: Workflow): Record<string, StageView> {
  return Object.fromEntries(
    Object.entries(workflow.stages ?? {}).map(([name, stage]) => [
      name,
      {
        actions: Object.entries(stage.actions ?? {}).map(([id, action]) => ({
          id,
          label: action.label ?? id,
          ...(action.to === undefined ? {} : { to: action.to }),
        })),
        ...(stage.display === undefined ? {} : { display: stage.display }),
      },
    ]),
  );
}
