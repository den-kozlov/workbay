// The executor loop (castle-keep's engine): poll the ready tickets, let the
// planner pick the ones that may run side by side, run an implementer and then
// a reviewer on each, at most `parallelism` at once, and hand the sound branches
// to the merger; with no work, wait longer each time.
import type { LifecycleEvent, LifecycleInfo } from "./plugin.ts";

/** A ready ticket as the planner sees it. */
export interface ReadyTicket {
  id: string;
  title: string;
  labels: string[];
  changeKey: string;
}

export const baseIdleMs = 60_000;

/** The wait after the n-th idle iteration in a row (from 0): the base, then ×2, up to 60 times the base. */
export function idleWait(idle: number, baseMs = baseIdleMs): number {
  return Math.min(baseMs * 2 ** idle, baseMs * 60);
}

/** One key for the whole ready set: it changes when a ticket joins, leaves or changes. */
export function readySetKey(tickets: ReadyTicket[]): string {
  return tickets
    .map((ticket) => `${ticket.id}:${ticket.changeKey}`)
    .sort()
    .join(",");
}

/** The ticket ids of `<plan>{"issues":[{"id":…}]}</plan>`, or undefined when the output has no readable plan. */
export function planOf(output: string): string[] | undefined {
  const text = /<plan>([\s\S]*?)<\/plan>/.exec(output)?.[1];
  if (text === undefined) return undefined;
  let plan: unknown;
  try {
    plan = JSON.parse(text);
  } catch {
    return undefined;
  }
  const issues = (plan as { issues?: unknown } | null)?.issues;
  if (!Array.isArray(issues)) return undefined;
  return issues.flatMap((issue: unknown) => {
    const id = (issue as { id?: unknown } | null)?.id;
    return typeof id === "string" || typeof id === "number" ? [String(id)] : [];
  });
}

export interface ExecutorHost {
  /** The project's ready tickets after a fresh poll, or undefined when the workflow has no executor. */
  ready(): Promise<ReadyTicket[] | undefined>;
  /** One planner pass over the ready tickets: its output. */
  plan(tickets: ReadyTicket[]): Promise<string>;
  /** One implementer run on the ticket, to its end: true when it ended with a signal. */
  implement(ticket: string): Promise<boolean>;
  /** One reviewer pass on the ticket's branch: true when the verdict is sound. */
  review(ticket: string): Promise<boolean>;
  /** Runs the gates on the ticket's branch before it may merge: true when they pass. */
  verify(ticket: string): Promise<boolean>;
  /** The ticket's branch passed review and the gates: it is a branch awaiting merge until it is in the base. */
  awaitMerge(ticket: string): Promise<void>;
  /** Merges the branches awaiting merge into the base and closes what was merged. */
  merge(): Promise<void>;
  settings(): Promise<{ parallelism: number; maxPlannerFailures: number }>;
  /** Waits `ms`, or less when the executor stops. */
  idle(ms: number): Promise<void>;
  /** A soft or hard stop: no new ticket starts; the ones in flight finish their implementer and reviewer. */
  stopped(): boolean;
  /** A hard stop: the agents were cut and nothing is merged; the branches stay for the next start. */
  halted(): boolean;
  /** Tells the plugins; never throws. */
  lifecycle<Event extends LifecycleEvent>(event: Event, info: LifecycleInfo[Event]): Promise<void>;
}

/** Runs the loop until the host stops; an iteration that does no work waits by `idleWait`. */
export async function runExecutor(host: ExecutorHost, baseMs = baseIdleMs): Promise<void> {
  let idle = 0;
  /** The ready set of the last idle iteration: planning it again would give the same empty plan. */
  let idleKey: string | undefined;
  /** Iterations that planned, for the plugins' lifecycle. */
  let iteration = 0;
  while (!host.stopped()) {
    // A failed poll or a worker that will not load is an iteration without work.
    const worked = await iterate().catch(() => false);
    if (worked) {
      idle = 0;
      continue;
    }
    await host.idle(idleWait(idle, baseMs));
    idle++;
  }
  await host.lifecycle("runEnd", {});

  async function iterate(): Promise<boolean> {
    // The branches a failed merger or a hard stop left wait for no plan; a merge that fails does not hold the ready tickets back.
    await host.merge().catch(() => undefined);
    const ready = await host.ready();
    if (ready === undefined || ready.length === 0) return false;
    const key = readySetKey(ready);
    if (key === idleKey) return false;
    const { parallelism, maxPlannerFailures } = await host.settings();
    const info = { iteration: ++iteration };
    await host.lifecycle("iterationStart", info);
    try {
      return await planAndImplement(ready, key, parallelism, maxPlannerFailures);
    } finally {
      await host.lifecycle("iterationEnd", info);
    }
  }

  async function planAndImplement(ready: ReadyTicket[], key: string, parallelism: number, maxPlannerFailures: number): Promise<boolean> {
    const readyIds = new Set(ready.map((ticket) => ticket.id));
    let plan: string[] | undefined;
    for (let attempt = 0; attempt < maxPlannerFailures && plan === undefined && !host.stopped(); attempt++) {
      plan = planOf(await host.plan(ready).catch(() => ""));
    }
    const planned = [...new Set(plan ?? [])].filter((id) => readyIds.has(id));
    if (planned.length === 0) {
      idleKey = key;
      return false;
    }
    idleKey = undefined;
    let sound = false;
    // Verification has its own slot: an implementer slot is free again as soon as its review ends.
    const verifySlot = serial();
    const verifications: Promise<void>[] = [];
    await pool(planned, parallelism, () => host.stopped(), async (id) => {
      if (!(await host.implement(id)) || host.halted() || !(await host.review(id))) return;
      verifications.push(verifySlot(async () => {
        if (host.halted() || !(await host.verify(id).catch(() => false))) return;
        await host.awaitMerge(id);
        sound = true;
      }));
    });
    await Promise.all(verifications);
    if (sound && !host.halted()) await host.merge();
    return true;
  }
}

/** Runs `work` on the items, `size` at once; once `stopped`, no further item starts. */
async function pool(items: string[], size: number, stopped: () => boolean, work: (item: string) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined && !stopped(); item = queue.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
}

/** Runs the jobs given to it one at a time, in order. */
function serial(): (job: () => Promise<void>) => Promise<void> {
  let tail = Promise.resolve();
  return (job) => (tail = tail.then(job));
}
