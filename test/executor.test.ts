import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { WebSocket } from "ws";
import type { AgentRun, AgentRunner } from "../src/agent-runner.ts";
import { startDaemon, type Daemon } from "../src/daemon.ts";
import { idleWait, planOf } from "../src/executor.ts";
import type { TicketInput } from "../src/sources/memory.ts";
import type { AgentAdapter, Pty, PtySpawn } from "../src/sessions.ts";
import { makeHome, makeProject, setTickets, ticket } from "./stand.ts";

const exec = promisify(execFile);

function workflowSource(executor: string): string {
  return `import { readFileSync } from "node:fs";
import { defineWorkflow, memory } from "workbay";

export default defineWorkflow({
  source: memory(() => JSON.parse(readFileSync(new URL("./tickets.json", import.meta.url), "utf8"))),
  stateOf: (ticket) => ticket.labels[0] ?? "needs-triage",
  roles: { planner: { model: "planner-model" }, implementer: { model: "implementer-model" } },
  prompts: { plan: "Plan these: {{TICKETS}}", implement: "Fix #{{TICKET}}." },
  stages: { ready: { actions: { pair: { kind: "pty", prompt: "Work on {{TICKET}}", cwd: "worktree" } } } },
  executor: ${executor},
});
`;
}

/** Plays the planner with `plan` and each implementer pass with `implement`, counting passes running at once. */
class ScriptedRunner implements AgentRunner {
  plans: string[][] = [];
  implemented: string[] = [];
  running = 0;
  mostAtOnce = 0;
  constructor(
    private readonly plan: (ready: string[]) => string,
    private readonly implement: (ticket: string) => Promise<string> = async () => "<promise>COMPLETE</promise>",
  ) {}

  async run(run: AgentRun) {
    if (run.model === "planner-model") {
      const ready = (JSON.parse(run.prompt.slice("Plan these: ".length)) as { id: string }[]).map((ticket) => ticket.id);
      this.plans.push(ready);
      return { output: this.plan(ready) };
    }
    const ticket = run.env.WORKBAY_TICKET!;
    this.implemented.push(ticket);
    this.running++;
    this.mostAtOnce = Math.max(this.mostAtOnce, this.running);
    try {
      const output = await this.implement(ticket);
      return { output, ...(output.includes("COMPLETE") ? { signal: "COMPLETE" as const } : {}) };
    } finally {
      this.running--;
    }
  }
}

const planAll = (ready: string[]) => `<plan>${JSON.stringify({ issues: ready.map((id) => ({ id })) })}</plan>`;

const daemons: Daemon[] = [];
after(() => Promise.all(daemons.map((daemon) => daemon.close())));

async function stand(tickets: TicketInput[], runner: AgentRunner, executor = `{ ready: "ready", parallelism: 2 }`, adapter?: AgentAdapter) {
  const home = await makeHome();
  const repo = await makeProject("omega", tickets);
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource(executor));
  await writeFile(join(repo, ".gitignore"), ".workbay/\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", ".gitignore"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]]) {
    await exec("git", args, { cwd: repo });
  }
  const daemon = await startDaemon({ home, pollMs: 50, idleMs: 20, runner, preflight: async () => [], ...(adapter === undefined ? {} : { adapter }) });
  daemons.push(daemon);
  const idles: number[] = [];
  const socket = new WebSocket(`${daemon.url.replace("http", "ws")}/api/events`);
  socket.on("message", (data) => {
    const message = JSON.parse(String(data)) as { type: string; event?: string; waitMs?: number };
    if (message.type === "executor" && message.event === "idle") idles.push(message.waitMs!);
  });
  await new Promise((resolve) => socket.on("open", resolve));
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
  await fetch(`${daemon.url}/api/projects/omega/executor/start`, { method: "POST" });
  return { repo, daemon, idles };
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 250; tries++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const blocked = (id: string, title: string, by: string): TicketInput => ({ ...ticket(id, title, ["ready"]), blockedBy: [by] });

test("the planner gets only unblocked ready tickets and implementers run its plan", async () => {
  const runner = new ScriptedRunner((ready) => planAll(ready.filter((id) => id !== "3").concat("99")));
  await stand(
    [
      ticket("1", "Ready", ["ready"]),
      ticket("2", "Ready too", ["ready"]),
      ticket("3", "Ready, left out of the plan", ["ready"]),
      blocked("4", "Blocked by an open ticket", "5"),
      ticket("5", "Not ready", ["needs-triage"]),
      blocked("6", "Blocked by a closed ticket", "7"),
      { ...ticket("7", "Done", ["ready"]), state: "closed" },
    ],
    runner,
  );
  await until(() => runner.implemented.length === 2, "the plan's implementers");
  assert.deepEqual(runner.plans[0]?.sort(), ["1", "2", "3", "6"]);
  assert.deepEqual(runner.implemented.sort(), ["1", "2"]);
});

test("no more implementers run at once than parallelism", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const runner = new ScriptedRunner(planAll, async () => {
    await gate;
    return "<promise>COMPLETE</promise>";
  });
  await stand([1, 2, 3, 4, 5].map((n) => ticket(String(n), `T${n}`, ["ready"])), runner);
  await until(() => runner.running === 2, "two implementers");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(runner.running, 2);
  release();
  await until(() => runner.implemented.length === 5, "all five implementers");
  assert.equal(runner.mostAtOnce, 2);
});

test("a pass without a signal is planned again and goes on on the same branch", async () => {
  let passes = 0;
  const runner = new ScriptedRunner(planAll, async () => (++passes === 1 ? "not done yet" : "<promise>COMPLETE</promise>"));
  const { repo } = await stand([ticket("1", "Two passes", ["ready"])], runner);
  await until(() => runner.implemented.length === 2, "the second pass");
  assert.equal(runner.plans.length, 2);
  const { stdout } = await exec("git", ["branch", "--list", "workbay/ticket-1"], { cwd: repo });
  assert.match(stdout, /workbay\/ticket-1/);
});

test("an unchanged ready set is not planned again, and a changed one is", async () => {
  const runner = new ScriptedRunner(() => "<plan>{\"issues\":[]}</plan>");
  const { repo, idles } = await stand([ticket("1", "Waits", ["ready"])], runner);
  await until(() => idles.length >= 4, "idle iterations");
  assert.equal(runner.plans.length, 1);
  await setTickets(repo, [ticket("1", "Waits", ["ready"]), ticket("2", "New", ["ready"])]);
  await until(() => runner.plans.length === 2, "a new plan");
  assert.deepEqual(runner.plans[1]?.sort(), ["1", "2"]);
});

test("maxPlannerFailures bounds the planner's attempts on one ready set", async () => {
  const runner = new ScriptedRunner(() => "no plan here");
  const { idles } = await stand([ticket("1", "Hard", ["ready"])], runner, `{ ready: "ready", maxPlannerFailures: 2 }`);
  await until(() => idles.length >= 3, "idle iterations");
  assert.equal(runner.plans.length, 2);
  assert.deepEqual(runner.implemented, []);
});

test("with no work the executor waits 1×, 2×, 4×… the base", async () => {
  const runner = new ScriptedRunner(planAll);
  const { idles } = await stand([ticket("1", "Not ready", ["needs-triage"])], runner);
  await until(() => idles.length >= 4, "idle iterations");
  assert.deepEqual(idles.slice(0, 4), [20, 40, 80, 160]);
  assert.deepEqual([0, 1, 5, 6, 7, 20].map((idle) => idleWait(idle)), [60_000, 120_000, 1_920_000, 3_600_000, 3_600_000, 3_600_000]);
});

test("a HITL action with cwd worktree opens the session in the ticket's worktree", async () => {
  const spawns: PtySpawn[] = [];
  const adapter: AgentAdapter = {
    spawn(spawn) {
      spawns.push(spawn);
      return { write() {}, resize() {}, onData() {}, onExit() {}, kill() {} } satisfies Pty;
    },
  };
  const runner = new ScriptedRunner(() => "<plan>{\"issues\":[]}</plan>");
  const { daemon } = await stand([ticket("1", "Pair on it", ["ready"])], runner, `{ ready: "ready" }`, adapter);
  const response = await fetch(`${daemon.url}/api/projects/omega/tickets/1/actions/pair`, { method: "POST" });
  assert.equal(response.status, 201);
  const cwd = spawns[0]?.cwd ?? "";
  assert.match(cwd, /worktrees\/omega\/1$/);
  const { stdout } = await exec("git", ["branch", "--show-current"], { cwd });
  assert.equal(stdout.trim(), "workbay/ticket-1");
});

test("planOf reads the plan's ticket ids", () => {
  assert.deepEqual(planOf('x <plan>{"issues":[{"id":"1"},{"id":2}]}</plan>'), ["1", "2"]);
  assert.equal(planOf("<plan>not json</plan>"), undefined);
  assert.equal(planOf("nothing"), undefined);
});
