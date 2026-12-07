import { z } from "zod";
import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import type { Plugin } from "./plugin.ts";
import type { TaskSource, Ticket } from "./source.ts";
import type { InboxItem } from "./inbox.ts";

/** A button of a stage. With `to` it moves the ticket to that stage; `kind` and the rest describe a session. */
export interface Action {
  label?: string;
  to?: string;
  kind?: "pty" | "sdk";
  /** The opening prompt of a session, any text; `{{TICKET}}` stands for the ticket id. `prompt` is the same. */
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

export type Role = "planner" | "implementer" | "reviewer" | "merger";

export interface RoleConfig {
  model: string;
  effort?: EffortLevel;
  /** The run is cut after this long. */
  timeoutMs?: number;
  /** The model by the ticket's label; the first of the ticket's labels found here wins. */
  byLabel?: Record<string, { model: string; effort?: EffortLevel }>;
}

export interface Workflow {
  source: TaskSource;
  stateOf(ticket: Ticket): string;
  stages?: Record<string, Stage>;
  /** Moves the ticket to the stage `to` with the tracker's primitives. */
  transition?(context: StageContext & { to: string }): unknown;
  roles?: Partial<Record<Role, RoleConfig>>;
  /**
   * Prompt templates by step; `{{TICKET}}` stands for the ticket id, `{{TICKETS}}` in `plan` for the ready tickets as JSON,
   * `{{BRANCHES}}` in `merge` for the branches to merge as JSON, `{{GATES}}` in `review` and `merge` for the gates,
   * `{{VERIFICATION}}` in `implement` for the ticket's verification plan (its acceptance criteria and `## Verification`);
   * `{{AUTONOMY}}` in `implement` for when the agent must stop and ask (with `executor.largeChange`);
   * the implementer reports it as `<verification-report>[{"item","result","evidence"}]</verification-report>`.
   * Without `review` the branches go to the merger unreviewed; without `merge` they stay to the operator.
   */
  prompts?: { plan?: string; implement?: string; review?: string; merge?: string };
  /** The project's checks (`npm test`): the base verification, run on each branch before merge; a failure blocks it. */
  gates?: string[];
  /** Shell commands run in a new worktree before the agent starts. */
  prepare?: string[];
  /** The executor loop; without it the daemon starts runs only when asked. */
  executor?: ExecutorConfig;
  /** Executor plugins, in order: `preStart`, `lifecycle`, `header`. */
  plugins?: Plugin[];
  /** The inbox order within the project: a higher number comes first; `defaultPriority` when unset. */
  priority?(item: InboxItem): number;
}

export interface ExecutorConfig {
  /** The stage whose tickets are ready for agents (when no open ticket blocks them). */
  ready: string;
  /** The stage of a ticket whose run asked the human; `ready-for-human` by default. */
  human?: string;
  /** The stage the operator's answer sends a ticket to triage with; `needs-triage` by default. */
  triage?: string;
  /** Implementer agents at once; 3 by default. */
  parallelism?: number;
  /** Planner attempts per iteration; 3 by default. */
  maxPlannerFailures?: number;
  /** Changed lines of a run above which the agent asks first and the run is flagged "large change"; 500 by default. */
  largeChange?: number;
}

/** The serializable part of a stage that the daemon and the page see. */
export interface StageView {
  actions: ({ id: string; label: string } & Pick<Action, "to" | "kind" | "command" | "prompt" | "model" | "cwd">)[];
  display?: Stage["display"];
}

/** The plain-data part of a workflow, which the worker hands to the daemon. */
export type RunConfig = Pick<Workflow, "roles" | "prompts" | "gates" | "prepare" | "executor">;

const fn = z.custom<(...args: never[]) => unknown>((value) => typeof value === "function", "expected a function");
const effort = z.enum(["low", "medium", "high", "xhigh", "max"]).optional();
const role = z.object({
  model: z.string(),
  effort,
  timeoutMs: z.number().positive().optional(),
  byLabel: z.record(z.string(), z.object({ model: z.string(), effort })).optional(),
});
const plugin = z.object({
  name: z.string(),
  preStart: fn.optional(),
  lifecycle: z.partialRecord(z.enum(["iterationStart", "branchReady", "mergeDone", "iterationEnd", "runEnd"]), fn).optional(),
  header: fn.optional(),
});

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
    roles: z.object({ planner: role, implementer: role, reviewer: role, merger: role }).partial().optional(),
    prompts: z.object({ plan: z.string(), implement: z.string(), review: z.string(), merge: z.string() }).partial().optional(),
    gates: z.array(z.string()).optional(),
    prepare: z.array(z.string()).optional(),
    executor: z
      .strictObject({
        ready: z.string(),
        human: z.string().optional(),
        triage: z.string().optional(),
        parallelism: z.number().int().positive().optional(),
        maxPlannerFailures: z.number().int().positive().optional(),
        largeChange: z.number().int().positive().optional(),
      })
      .optional(),
    plugins: z.array(plugin).optional(),
    priority: fn.optional(),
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
        actions: Object.entries(stage.actions ?? {}).map(([id, { label = id, ...action }]) => ({ id, label, ...action })),
        ...(stage.display === undefined ? {} : { display: stage.display }),
      },
    ]),
  );
}

/** The model and effort of a role for a ticket with these labels: by the first label in `byLabel`, else the role's. */
export function roleFor(role: RoleConfig, labels: string[]): { model: string; effort?: EffortLevel } {
  const byLabel = labels.map((label) => role.byLabel?.[label]).find((choice) => choice !== undefined);
  const { model, effort } = byLabel ?? role;
  return effort === undefined ? { model } : { model, effort };
}
