// The executor's plugin API (D14): a TS module imported in workflow.ts. It runs
// in the project worker; the daemon reaches it by RPC. No gates: the Claude
// limits are in the AgentRunner core (./limits.ts).
import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import type { Role } from "./workflow.ts";

/** The options of one agent run that the core proposes and a plugin may change. */
export interface StartOptions {
  model: string;
  effort?: EffortLevel;
  /** The run is cut after this long. */
  timeoutMs?: number;
  env: Record<string, string>;
}

export interface PreStartInput {
  role: Role;
  /** The ticket of an implementer; none for the planner. */
  ticket?: { id: string; title: string; body: string; labels: string[] };
  proposed: StartOptions;
}

export interface StartChanges extends Partial<StartOptions> {
  /** One line on the agent's row; the last plugin's note wins. */
  note?: string;
}

export interface LifecycleInfo {
  iterationStart: { iteration: number };
  branchReady: { ticket: string; branch: string };
  mergeDone: { merged: string[] };
  iterationEnd: { iteration: number };
  runEnd: Record<string, never>;
}

export type LifecycleEvent = keyof LifecycleInfo;

/** Awaited in plugin order; an error is reported and the run goes on. */
export type Lifecycle = { [Event in LifecycleEvent]?: (info: LifecycleInfo[Event]) => unknown };

/** What a plugin shows in the UI header. */
export type HeaderElement =
  | { kind: "meter"; label: string; percent?: number; warn?: number; stop?: number; resetsAt?: string }
  | { kind: "text"; text: string }
  | { kind: "badge"; text: string; level: "ok" | "warn" | "error" };

/** The header elements of one plugin. */
export interface PluginHeader {
  plugin: string;
  elements: HeaderElement[];
}

export interface Plugin {
  name: string;
  preStart?(input: PreStartInput): StartChanges | undefined | Promise<StartChanges | undefined>;
  lifecycle?: Lifecycle;
  header?(): HeaderElement[] | Promise<HeaderElement[]>;
}

/** The start options after every plugin's preStart, and the last plugin's note. */
export type PreStartResult = StartOptions & { note?: string };

/** Applies each plugin's preStart in plugin order. */
export async function applyPreStart(plugins: Plugin[], input: PreStartInput): Promise<PreStartResult> {
  let options: PreStartResult = input.proposed;
  for (const plugin of plugins) {
    const changes = await plugin.preStart?.({ ...input, proposed: options });
    if (changes === undefined) continue;
    const { env, ...rest } = changes;
    options = { ...options, ...rest, env: { ...options.env, ...env } };
  }
  return options;
}

/** Calls the event on each plugin in order; returns the errors as `plugin: message`. */
export async function emitLifecycle<Event extends LifecycleEvent>(plugins: Plugin[], event: Event, info: LifecycleInfo[Event]): Promise<string[]> {
  const errors: string[] = [];
  for (const plugin of plugins) {
    try {
      await plugin.lifecycle?.[event]?.(info);
    } catch (error) {
      errors.push(`${plugin.name}: ${(error as Error).message}`);
    }
  }
  return errors;
}

/** The header elements of each plugin that has a header, in plugin order. */
export function pluginHeaders(plugins: Plugin[]): Promise<PluginHeader[]> {
  const withHeader = plugins.filter((plugin) => plugin.header !== undefined);
  return Promise.all(withHeader.map(async (plugin) => ({ plugin: plugin.name, elements: await plugin.header!() })));
}
