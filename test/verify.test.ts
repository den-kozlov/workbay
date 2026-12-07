import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { chromium } from "playwright";
import type { AgentRun, AgentRunner } from "../src/agent-runner.ts";
import { startDaemon, type Daemon, type SessionContext } from "../src/daemon.ts";
import type { RunView } from "../src/runs.ts";
import type { AgentAdapter, Pty, SessionView } from "../src/sessions.ts";
import type { Ticket } from "../src/source.ts";
import { makeHome, makeProject } from "./stand.ts";

const exec = promisify(execFile);
const git = (cwd: string, ...args: string[]) => exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });

const quietPty: Pty = { write() {}, resize() {}, onData() {}, onExit() {}, kill() {} };
const adapter: AgentAdapter = { spawn: () => quietPty };

const planned = "## Acceptance criteria\n\n- [ ] It answers.\n- [x] It logs.\n\n## Verification\n\nAPI tests.\n";

/** The gate marks its start and end in `marks`: a slow check, failing on a branch with fail.txt. */
function workflowSource(marks: string): string {
  return `import { defineWorkflow, memory } from "workbay";

export default defineWorkflow({
  source: memory([
    { id: "1", title: "Planned", labels: ["ready"], body: ${JSON.stringify(planned)} },
    { id: "2", title: "Unplanned", labels: ["ready"], body: "Just do it." },
  ]),
  stateOf: (ticket) => ticket.labels[0] ?? "needs-triage",
  stages: { ready: { actions: { pair: { kind: "pty", prompt: "{{TICKET}}" } } } },
  roles: { planner: { model: "planner" }, implementer: { model: "implementer" }, merger: { model: "merger" } },
  prompts: { plan: "Plan these: {{TICKETS}}", implement: "{{TICKET}}|{{VERIFICATION}}", merge: "{{BRANCHES}}" },
  gates: ["touch ${marks}/start-$(git rev-parse --abbrev-ref HEAD | tr / -); sleep 0.4; touch ${marks}/end; test ! -f fail.txt"],
  executor: { ready: "ready", parallelism: 1 },
});
`;
}

class ScriptedRunner implements AgentRunner {
  prompts = new Map<string, string>();
  /** Whether a gate was running while an implementer run of ticket 2 started (later ones are fix runs). */
  gateRunningAtStartOf2 = false;
  merged: string[] = [];
  /** The runs the daemon shows while each implementer runs. */
  runsSeen = new Map<string, RunView[]>();
  daemonUrl = "";
  constructor(private readonly marks: string) {}

  async run(run: AgentRun) {
    if (run.model === "planner") return { output: `<plan>{"issues":[{"id":"1"},{"id":"2"}]}</plan>` };
    if (run.model === "implementer") {
      const [ticket = "", plan = ""] = run.prompt.split("|");
      this.prompts.set(ticket, plan);
      this.runsSeen.set(ticket, (await (await fetch(`${this.daemonUrl}/api/runs`)).json()) as RunView[]);
      if (ticket === "2") this.gateRunningAtStartOf2 ||= existsSync(join(this.marks, "start-workbay-ticket-1")) && !existsSync(join(this.marks, "end"));
      await writeFile(join(run.cwd, ticket === "2" ? "fail.txt" : "t1.txt"), ticket);
      await git(run.cwd, "add", ".");
      await git(run.cwd, "commit", "-q", "-m", `feat: ticket ${ticket}`);
      const report = [{ item: "It answers.", result: ticket === "1" ? "pass" : "fail", evidence: `run ${ticket}` }];
      return { output: `<verification-report>${JSON.stringify(report)}</verification-report><promise>COMPLETE</promise>`, signal: "COMPLETE" as const };
    }
    const branches = (JSON.parse(run.prompt) as { branch: string }[]).map(({ branch }) => branch);
    for (const branch of branches) await git(run.cwd, "merge", "-q", "--no-ff", branch, "-m", `Merge ${branch}`);
    this.merged.push(...branches);
    return { output: "" };
  }
}

const daemons: Daemon[] = [];
after(() => Promise.all(daemons.map((daemon) => daemon.close())));

async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 1000; tries++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("gates block a failing branch before merge, in their own slot; the plan, the flag and the report reach the panel", async () => {
  const marks = await mkdtemp(join(tmpdir(), "workbay-marks-"));
  const home = await makeHome();
  const repo = await makeProject("sigma", []);
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource(marks));
  await writeFile(join(repo, ".gitignore"), ".workbay/\n");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "add", ".gitignore");
  await git(repo, "commit", "-q", "-m", "init");
  const runner = new ScriptedRunner(marks);
  const daemon = await startDaemon({ home, pollMs: 50, idleMs: 20, runner, adapter, preflight: async () => [] });
  daemons.push(daemon);
  runner.daemonUrl = daemon.url;
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
  await fetch(`${daemon.url}/api/projects/sigma/executor/start`, { method: "POST" });
  const view = async (id: string) => (await (await fetch(`${daemon.url}/api/projects/sigma/tasks/${id}`)).json()) as Ticket;

  await until(async () => (await view("1")).state === "closed", "ticket 1 merged and closed");
  await until(async () => (await view("2")).comments.some((comment) => comment.body.includes("**Gates failed**")), "the gate failure on 2");

  assert.deepEqual(runner.merged, ["workbay/ticket-1"], "the failing branch never reaches the merger");
  await assert.rejects(git(repo, "merge-base", "--is-ancestor", "workbay/ticket-2", "main"));
  assert.equal((await view("2")).state, "open");
  assert.ok(runner.gateRunningAtStartOf2, "the implementer of 2 started while the gate of 1 ran, with parallelism 1");

  assert.equal(runner.prompts.get("1"), "- It answers.\n- It logs.\n\nAPI tests.");
  assert.equal(runner.prompts.get("2"), "no verification plan");
  assert.deepEqual(runner.runsSeen.get("2")?.find((run) => run.ticket === "2")?.flags, ["no verification plan"]);
  assert.equal(runner.runsSeen.get("1")?.find((run) => run.ticket === "1")?.flags, undefined);

  const session = (await (await fetch(`${daemon.url}/api/projects/sigma/tickets/2/actions/pair`, { method: "POST" })).json()) as SessionView;
  const context = (await (await fetch(`${daemon.url}/api/sessions/${session.id}/context`)).json()) as SessionContext;
  assert.deepEqual(context.verification, { criteria: [], flags: ["no verification plan"], report: [{ item: "It answers.", result: "fail", evidence: "run 2" }] });

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`${daemon.url}${session.url}`);
    const panel = page.locator("#context .verification");
    await panel.locator(".report").waitFor();
    assert.equal(await panel.locator(".flag").textContent(), "⚠ no verification plan");
    assert.equal(await panel.locator(".report.fail").textContent(), "fail · It answers. · run 2");

    const one = (await (await fetch(`${daemon.url}/api/projects/sigma/tickets/1/actions/pair`, { method: "POST" })).json()) as SessionView;
    await page.goto(`${daemon.url}${one.url}`);
    await panel.locator(".report").waitFor();
    assert.deepEqual(await panel.locator(".criterion").allTextContents(), ["☐ It answers.", "☑ It logs."]);
    assert.equal(await panel.locator(".criterion.checked").count(), 1);
    assert.equal(await panel.locator(".plan").textContent(), "API tests.");
    assert.equal(await panel.locator(".flag").count(), 0);
    assert.equal(await panel.locator(".report.pass").textContent(), "pass · It answers. · run 1");
  } finally {
    await browser.close();
  }
});
