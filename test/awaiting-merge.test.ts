import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import type { AgentRun, AgentRunner } from "../src/agent-runner.ts";
import { startDaemon, type Daemon } from "../src/daemon.ts";
import type { InboxSection } from "../src/inbox.ts";
import type { Ticket } from "../src/source.ts";
import { makeHome, makeProject } from "./stand.ts";

const exec = promisify(execFile);
const git = (cwd: string, ...args: string[]) => exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });

/** One ready ticket; a move to the human stage fails, a move anywhere else relabels the ticket. */
const workflowSource = `import { defineWorkflow, memory } from "workbay";

export default defineWorkflow({
  source: memory([{ id: "1", title: "T1", labels: ["ready"] }]),
  stateOf: (ticket) => ticket.labels[0] ?? "needs-triage",
  async transition({ ticket, source, to }) {
    if (to === "ready-for-human") throw new Error("the tracker refuses the human stage");
    await source.setLabels(ticket.id, [to]);
  },
  roles: {
    planner: { model: "planner" },
    implementer: { model: "implementer" },
    reviewer: { model: "reviewer" },
    merger: { model: "merger" },
  },
  prompts: { plan: "Plan these: {{TICKETS}}", implement: "{{TICKET}}", review: "{{TICKET}}", merge: "{{BRANCHES}}" },
  gates: ["test ! -f fail.txt"],
  executor: { ready: "ready", parallelism: 1 },
});
`;

class ScriptedRunner implements AgentRunner {
  implemented = 0;
  merges = 0;
  signal: "COMPLETE" | "NEEDS-HUMAN" = "COMPLETE";
  /** What blocks the branch of the first implementer run. */
  block: "review" | "gates" | undefined;
  mergerWorks = true;
  /** The merger waits for it, then merges or not. */
  mergerHold: Promise<void> | undefined;
  mergerStarted = () => {};

  async run(run: AgentRun) {
    if (run.model === "planner") {
      const ready = (JSON.parse(run.prompt.slice("Plan these: ".length)) as { id: string }[]).map(({ id }) => ({ id }));
      return { output: `<plan>${JSON.stringify({ issues: ready })}</plan>` };
    }
    if (run.model === "implementer") {
      const first = ++this.implemented === 1;
      await writeFile(join(run.cwd, `run${this.implemented}.txt`), "work");
      if (first && this.block === "gates") await writeFile(join(run.cwd, "fail.txt"), "fail");
      if (!first) await git(run.cwd, "rm", "-q", "--ignore-unmatch", "fail.txt");
      await git(run.cwd, "add", ".");
      await git(run.cwd, "commit", "-q", "-m", `feat: run ${this.implemented}`);
      return this.signal === "COMPLETE" ? { output: "", signal: "COMPLETE" as const } : { output: "", signal: "NEEDS-HUMAN" as const, question: "Which colour?" };
    }
    if (run.model === "reviewer") {
      const blocked = this.block === "review" && this.implemented === 1;
      return { output: `<architecture>${blocked ? "blocked" : "sound"}</architecture>` };
    }
    this.merges++;
    this.mergerStarted();
    await this.mergerHold;
    if (!this.mergerWorks) return { output: "" };
    for (const { branch } of JSON.parse(run.prompt) as { branch: string }[]) await git(run.cwd, "merge", "-q", "--no-ff", branch, "-m", `Merge ${branch}`);
    return { output: "" };
  }
}

const daemons: Daemon[] = [];
after(() => Promise.all(daemons.map((daemon) => daemon.close())));

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 1000; tries++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function stand() {
  const home = await makeHome();
  const repo = await makeProject("omega", []);
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource);
  await writeFile(join(repo, ".gitignore"), ".workbay/\n");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "add", ".gitignore");
  await git(repo, "commit", "-q", "-m", "init");
  const runner = new ScriptedRunner();
  const open = async () => {
    const daemon = await startDaemon({ home, pollMs: 50, idleMs: 20, runner, limits: async () => undefined, preflight: async () => [] });
    daemons.push(daemon);
    return daemon;
  };
  let daemon = await open();
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
  const executor = (path: string, body: unknown = {}) => fetch(`${daemon.url}/api/projects/omega/executor/${path}`, { method: "POST", body: JSON.stringify(body) });
  const running = async () => ((await (await fetch(`${daemon.url}/api/projects/omega/executor`)).json()) as { status: string }).status !== "stopped";
  const inbox = async () => ((await (await fetch(`${daemon.url}/api/inbox`)).json()) as InboxSection[]).flatMap((section) => section.items);
  return {
    home,
    repo,
    runner,
    start: () => executor("start"),
    async stop(mode: "soft" | "hard") {
      await executor("stop", { mode });
      await until(async () => !(await running()), "the executor stopped");
    },
    async restart() {
      await daemon.close();
      daemons.splice(daemons.indexOf(daemon), 1);
      daemon = await open();
    },
    ticket: async () => (await (await fetch(`${daemon.url}/api/projects/omega/tasks/1`)).json()) as Ticket,
    inbox,
    mergeFailure: async () => (await inbox()).find((item) => item.kind === "failure" && item.reason === "merge failed"),
    post: (path: string, body: unknown = {}) => fetch(`${daemon.url}${path}`, { method: "POST", body: JSON.stringify(body) }),
  };
}

/** The merger's next call waits until `release`; `started` resolves when it begins. */
function holdMerger(runner: ScriptedRunner): { started: Promise<void>; release: () => void } {
  let release = () => {};
  runner.mergerHold = new Promise((resolve) => (release = resolve));
  const started = new Promise<void>((resolve) => (runner.mergerStarted = resolve));
  return { started, release: () => { runner.mergerHold = undefined; release(); } };
}

for (const block of ["review", "gates"] as const) {
  test(`a branch blocked by ${block === "review" ? "review" : "the gates"} gets a fix run without a restart`, async () => {
    const { runner, start, ticket } = await stand();
    runner.block = block;
    await start();
    await until(async () => (await ticket()).state === "closed", "ticket 1 closed after its fix run");
    assert.equal(runner.implemented, 2);
    assert.equal(runner.merges, 1);
  });
}

test("NEEDS-HUMAN whose move to the human stage failed: the ticket waits for the answer, across a restart", async () => {
  const { runner, start, restart, ticket, inbox, post } = await stand();
  runner.signal = "NEEDS-HUMAN";
  await start();
  await until(async () => (await ticket()).comments.some((comment) => comment.body.startsWith("**Merged, left open")), "the branch merged, the ticket left open");
  await pause(300);
  assert.equal(runner.implemented, 1, "not taken before the restart");

  await restart();
  await start();
  await pause(300);
  assert.equal(runner.implemented, 1, "not taken after the restart");

  const question = (await inbox()).find((item) => item.kind === "question");
  assert.ok(question !== undefined);
  runner.signal = "COMPLETE";
  assert.equal((await post(`/api/inbox/${encodeURIComponent(question.id)}/answer`, { answer: "Blue", to: "agent" })).status, 200);
  await until(() => runner.implemented === 2, "the answered ticket taken again");
});

test("a branch the merger failed on merges after a restart without a new implementer run", async () => {
  const { runner, start, stop, restart, ticket } = await stand();
  const merger = holdMerger(runner);
  runner.mergerWorks = false;
  await start();
  await merger.started;
  const stopped = stop("soft");
  merger.release();
  await stopped;
  assert.equal(runner.merges, 1);
  assert.equal((await ticket()).state, "open");

  await restart();
  runner.mergerWorks = true;
  await start();
  await until(async () => (await ticket()).state === "closed", "ticket 1 merged and closed");
  assert.equal(runner.implemented, 1);
  assert.equal(runner.merges, 2);
});

test("a hard stop before the merge: the next start merges the branch without an implementer run", async () => {
  const { runner, start, stop, ticket } = await stand();
  const merger = holdMerger(runner);
  runner.mergerWorks = false;
  await start();
  await merger.started;
  const stopped = stop("hard");
  merger.release();
  await stopped;
  assert.equal((await ticket()).state, "open");

  runner.mergerWorks = true;
  await start();
  await until(async () => (await ticket()).state === "closed", "ticket 1 merged and closed");
  assert.equal(runner.implemented, 1);
});

test("the merger fails twice: a merge failed item, kept across a restart; its dismissal brings another attempt", async () => {
  const { runner, start, stop, restart, ticket, mergeFailure, post } = await stand();
  runner.mergerWorks = false;
  await start();
  await until(async () => (await mergeFailure()) !== undefined, "the merge failed item");
  await pause(300);
  assert.equal(runner.merges, 2, "no third attempt before the dismissal");
  await stop("soft");

  await restart();
  const item = await mergeFailure();
  assert.ok(item !== undefined, "still listed after the restart");
  runner.mergerWorks = true;
  assert.equal((await post(`/api/inbox/${encodeURIComponent(item.id)}/dismiss`)).status, 200);
  assert.equal(await mergeFailure(), undefined);
  await start();
  await until(async () => (await ticket()).state === "closed", "ticket 1 merged and closed");
  assert.equal(runner.merges, 3);
  assert.equal(runner.implemented, 1);
});

test("the operator merges an awaiting branch by hand: the ticket closes without the merger", async () => {
  const { repo, runner, start, ticket, mergeFailure } = await stand();
  runner.mergerWorks = false;
  await start();
  await until(async () => (await mergeFailure()) !== undefined, "the merge failed item");
  await git(repo, "merge", "-q", "--no-ff", "workbay/ticket-1", "-m", "by hand");
  await until(async () => (await ticket()).state === "closed", "ticket 1 closed");
  assert.equal(runner.merges, 2);
  assert.equal(runner.implemented, 1);
});

test("the operator deletes an awaiting branch: the ticket is ready for a fix run", async () => {
  const { home, repo, runner, start, mergeFailure } = await stand();
  runner.mergerWorks = false;
  await start();
  await until(async () => (await mergeFailure()) !== undefined, "the merge failed item");
  await git(repo, "worktree", "remove", "--force", join(home, "worktrees", "omega", "1"));
  await git(repo, "branch", "-q", "-D", "workbay/ticket-1");
  await until(() => runner.implemented === 2, "the fix run");
});
