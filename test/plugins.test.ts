import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { WebSocket } from "ws";
import type { AgentRun, AgentRunner } from "../src/agent-runner.ts";
import { startDaemon, type Daemon } from "../src/daemon.ts";
import { limitWait, parseUsage, type LimitSource } from "../src/limits.ts";
import type { TicketInput } from "../src/sources/memory.ts";
import { makeHome, makeProject, ticket } from "./stand.ts";

const exec = promisify(execFile);

// A plugin of the project, beside its workflow.ts: it picks a model, notes it, logs lifecycle events and shows a badge.
const pluginFixture = `import { appendFileSync } from "node:fs";
import type { Plugin } from "workbay";

const log = (line: string) => appendFileSync(new URL("./lifecycle.log", import.meta.url), line + "\\n");

export const fixture: Plugin = {
  name: "fixture",
  preStart({ role, ticket, proposed }) {
    if (role !== "implementer" || !ticket?.title.includes("small")) return undefined;
    return { model: "small-model", effort: "low", timeoutMs: 5000, env: { FROM_PLUGIN: "1" }, note: "small by title" };
  },
  lifecycle: {
    iterationStart: ({ iteration }) => log("iterationStart " + iteration),
    branchReady: ({ ticket, branch }) => log("branchReady " + ticket + " " + branch),
    mergeDone: ({ merged }) => log("mergeDone " + merged.join(",")),
    iterationEnd: ({ iteration }) => log("iterationEnd " + iteration),
    runEnd: () => log("runEnd"),
  },
  header: () => [{ kind: "badge", text: "fixture on", level: "ok" }],
};
`;

const workflowSource = `import { readFileSync } from "node:fs";
import { defineWorkflow, jev, memory } from "workbay";
import { fixture } from "./plugin.ts";

export default defineWorkflow({
  source: memory(() => JSON.parse(readFileSync(new URL("./tickets.json", import.meta.url), "utf8"))),
  stateOf: (ticket) => (ticket.labels.includes("ready") ? "ready" : "needs-triage"),
  roles: {
    planner: { model: "planner-model" },
    implementer: { model: "implementer-model", byLabel: { docs: { model: "docs-model" } } },
    merger: { model: "merger-model" },
  },
  prompts: { plan: "Plan these: {{TICKETS}}", implement: "Fix #{{TICKET}}.", merge: "Merge {{BRANCHES}}" },
  executor: { ready: "ready" },
  plugins: [fixture, jev({ cheapModel: "cheap-model", ask: async ({ title }) => (title.includes("easy") ? 0.95 : 0.2) })],
});
`;

class ScriptedRunner implements AgentRunner {
  runs: (AgentRun & { at: number })[] = [];
  async run(run: AgentRun) {
    if (run.model === "planner-model") {
      const ready = (JSON.parse(run.prompt.slice("Plan these: ".length)) as { id: string }[]).map(({ id }) => ({ id }));
      return { output: `<plan>${JSON.stringify({ issues: ready })}</plan>` };
    }
    if (run.model === "merger-model") {
      for (const { branch } of JSON.parse(run.prompt.slice("Merge ".length)) as { branch: string }[]) {
        await exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", branch, "-m", `Merge ${branch}`], { cwd: run.cwd });
      }
      return { output: "" };
    }
    await exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "work"], { cwd: run.cwd });
    this.runs.push({ ...run, at: Date.now() });
    return { output: "<promise>COMPLETE</promise>", signal: "COMPLETE" as const };
  }
}

const daemons: Daemon[] = [];
after(() => Promise.all(daemons.map((daemon) => daemon.close())));

async function stand(tickets: TicketInput[], options: { limits?: LimitSource; limitMarginMs?: number } = {}) {
  const home = await makeHome();
  const repo = await makeProject("omega", tickets);
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource);
  await writeFile(join(repo, ".workbay", "plugin.ts"), pluginFixture);
  await writeFile(join(repo, ".gitignore"), ".workbay/\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", ".gitignore"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]]) {
    await exec("git", args, { cwd: repo });
  }
  const runner = new ScriptedRunner();
  const daemon = await startDaemon({ home, pollMs: 50, idleMs: 20, runner, limits: async () => undefined, preflight: async () => [], ...options });
  daemons.push(daemon);
  const events: { type: string; event?: unknown }[] = [];
  const socket = new WebSocket(`${daemon.url.replace("http", "ws")}/api/events`);
  socket.on("message", (data) => events.push(JSON.parse(String(data)) as { type: string }));
  await new Promise((resolve) => socket.on("open", resolve));
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
  await fetch(`${daemon.url}/api/projects/omega/executor/start`, { method: "POST" });
  return { repo, daemon, runner, events };
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 250; tries++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("the model comes from the role, the ticket's label, a fixture plugin and jev", async () => {
  const { runner, events } = await stand([
    ticket("1", "A hard one", ["ready"]),
    ticket("2", "A docs change", ["ready", "docs"]),
    ticket("3", "A small fix", ["ready"]),
    ticket("4", "An easy fix", ["ready"]),
  ]);
  await until(() => runner.runs.length === 4, "four implementers");
  const byTicket = Object.fromEntries(runner.runs.map((run) => [run.env.WORKBAY_TICKET, run]));
  assert.equal(byTicket["1"]?.model, "implementer-model");
  assert.equal(byTicket["2"]?.model, "docs-model");
  assert.equal(byTicket["3"]?.model, "small-model");
  assert.equal(byTicket["3"]?.effort, "low");
  assert.equal(byTicket["3"]?.timeoutMs, 5000);
  assert.equal(byTicket["3"]?.env.FROM_PLUGIN, "1");
  assert.equal(byTicket["4"]?.model, "cheap-model");

  const starts = () => events.flatMap((message) => (message.type === "run-event" ? [message.event as { type: string; model?: string; note?: string }] : [])).filter((event) => event.type === "agent-start");
  await until(() => starts().length === 4, "four agent-start events");
  assert.ok(starts().some((event) => event.model === "small-model" && event.note === "P(easy) 0.20"), "the last plugin's note wins");
  assert.ok(starts().some((event) => event.model === "cheap-model" && event.note === "P(easy) 0.95"));
});

test("plugins get the lifecycle events and show in the header", async () => {
  const { repo, daemon, runner } = await stand([ticket("1", "One", ["ready"])]);
  await until(() => runner.runs.length === 1, "the implementer");
  const header = (await (await fetch(`${daemon.url}/api/header`)).json()) as { limits: unknown; plugins: unknown[] };
  assert.deepEqual(header, { limits: null, plugins: [{ project: "omega", plugin: "fixture", elements: [{ kind: "badge", text: "fixture on", level: "ok" }] }] });
  const log = join(repo, ".workbay", "lifecycle.log");
  for (let tries = 0; tries < 100 && !(await readFile(log, "utf8")).includes("iterationEnd 1"); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  await daemon.close();
  daemons.splice(daemons.indexOf(daemon), 1);
  const lines = (await readFile(log, "utf8")).trim().split("\n");
  assert.deepEqual(lines.slice(0, 4), ["iterationStart 1", "branchReady 1 workbay/ticket-1", "mergeDone workbay/ticket-1", "iterationEnd 1"]);
  assert.equal(lines.at(-1), "runEnd");
});

test("near a Claude limit a new agent waits for the window's reset", async () => {
  let resetsAt: number | undefined;
  const limits: LimitSource = async () => {
    resetsAt ??= Date.now() + 400;
    return {
      fiveHour: Date.now() < resetsAt ? { percent: 95, resetsAt: new Date(resetsAt).toISOString() } : { percent: 3 },
      sevenDay: { percent: 40 },
    };
  };
  const { daemon, runner, events } = await stand([ticket("1", "One", ["ready"])], { limits, limitMarginMs: 50 });
  await until(() => runner.runs.length === 1, "the implementer");
  assert.ok(runner.runs[0]!.at >= resetsAt! + 50, "the agent started after the reset and the margin");
  assert.ok(events.some((message) => message.type === "limits" && message.event === "wait"));
  const header = (await (await fetch(`${daemon.url}/api/header`)).json()) as { limits: { fiveHour: { percent: number }; stops: unknown } };
  assert.equal(header.limits.fiveHour.percent, 3);
  assert.deepEqual(header.limits.stops, { fiveHour: 90, sevenDay: 95 });
});

test("limitWait opens below 5h 90 % and 7d 95 %, else waits to the latest reset plus the margin", () => {
  const at = (ms: number) => new Date(ms).toISOString();
  assert.equal(limitWait({ fiveHour: { percent: 89 }, sevenDay: { percent: 94 } }, 0), undefined);
  assert.equal(limitWait({ fiveHour: { percent: 90, resetsAt: at(1000) }, sevenDay: { percent: 10 } }, 0, 100), 1100);
  assert.equal(limitWait({ fiveHour: { percent: 95, resetsAt: at(1000) }, sevenDay: { percent: 96, resetsAt: at(5000) } }, 0, 100), 5100);
  assert.equal(limitWait({ fiveHour: { percent: 10 }, sevenDay: { percent: 95 } }, 0), 60_000);
  assert.deepEqual(parseUsage({ five_hour: { utilization: 12, resets_at: "2026-12-07T10:00:00Z" }, seven_day: { utilization: 50 } }), {
    fiveHour: { percent: 12, resetsAt: "2026-12-07T10:00:00Z" },
    sevenDay: { percent: 50 },
  });
  assert.throws(() => parseUsage({}), /utilization/);
});
