import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import type { AgentRun, AgentRunner } from "../src/agent-runner.ts";
import { startDaemon, verdictOf, type Daemon } from "../src/daemon.ts";
import type { Ticket } from "../src/source.ts";
import { makeHome, makeProject } from "./stand.ts";

const exec = promisify(execFile);
const git = (cwd: string, ...args: string[]) => exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });

const workflowSource = `import { defineWorkflow, memory } from "workbay";

export default defineWorkflow({
  source: memory(["1", "2", "3", "4"].map((id) => ({ id, title: "T" + id, labels: ["ready"] }))),
  stateOf: (ticket) => ticket.labels[0] ?? "needs-triage",
  roles: {
    planner: { model: "planner" },
    implementer: { model: "implementer" },
    reviewer: { model: "reviewer" },
    merger: { model: "merger" },
  },
  prompts: {
    plan: "Plan these: {{TICKETS}}",
    implement: "{{TICKET}}",
    review: "{{TICKET}} {{GATES}}",
    merge: "{{GATES}} {{BRANCHES}}",
  },
  gates: ["test -d .git || test -f .git"],
  executor: { ready: "ready", parallelism: 2 },
});
`;

/** Ticket 1 is done, 2 needs the human, 3 is blocked by the reviewer, 4 was merged before (a hard stop). */
class ScriptedRunner implements AgentRunner {
  merges: { prompt: string; branches: string[] }[] = [];
  reviews: string[] = [];
  constructor(private readonly repo: string) {}

  async run(run: AgentRun) {
    if (run.model === "planner") {
      const ready = (JSON.parse(run.prompt.slice("Plan these: ".length)) as { id: string }[]).map((ticket) => ticket.id);
      return { output: `<plan>${JSON.stringify({ issues: ready.map((id) => ({ id })) })}</plan>` };
    }
    if (run.model === "implementer") {
      const ticket = run.prompt;
      await writeFile(join(run.cwd, `t${ticket}.txt`), ticket);
      await git(run.cwd, "add", ".");
      await git(run.cwd, "commit", "-q", "-m", `feat: ticket ${ticket}`);
      if (ticket === "4") await git(this.repo, "merge", "-q", "--no-ff", "workbay/ticket-4", "-m", "merged before");
      if (ticket === "2") return { output: "", signal: "NEEDS-HUMAN" as const, question: "Which colour?" };
      return { output: "", signal: "COMPLETE" as const };
    }
    if (run.model === "reviewer") {
      this.reviews.push(run.prompt);
      if (!run.prompt.startsWith("3 ")) return { output: "<architecture>sound</architecture>" };
      await writeFile(join(run.cwd, "t3.txt"), "rewritten");
      await git(run.cwd, "commit", "-q", "-am", "review: rewrite");
      return { output: "<architecture>blocked</architecture><architecture-note>The shape is wrong.</architecture-note>" };
    }
    const branches = (JSON.parse(run.prompt.slice(run.prompt.indexOf("["))) as { branch: string }[]).map(({ branch }) => branch);
    this.merges.push({ prompt: run.prompt, branches });
    for (const branch of branches) await git(run.cwd, "merge", "-q", "--no-ff", branch, "-m", `Merge ${branch}`);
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

test("implement → review → merge → close: the orchestrator closes merged tickets, a blocked branch stays", async () => {
  const home = await makeHome();
  const repo = await makeProject("omega", []);
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource);
  await writeFile(join(repo, ".gitignore"), ".workbay/\n");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "add", ".gitignore");
  await git(repo, "commit", "-q", "-m", "init");
  const runner = new ScriptedRunner(repo);
  const daemon = await startDaemon({ home, pollMs: 50, idleMs: 20, runner, preflight: async () => [] });
  daemons.push(daemon);
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
  await fetch(`${daemon.url}/api/projects/omega/executor/start`, { method: "POST" });
  const view = async (id: string) => (await (await fetch(`${daemon.url}/api/projects/omega/tasks/${id}`)).json()) as Ticket;
  const branch = async (id: string) => (await git(repo, "branch", "--list", `workbay/ticket-${id}`)).stdout.trim();
  const worktree = join(home, "worktrees", "omega");

  await until(async () => (await view("1")).state === "closed" && (await view("4")).state === "closed", "tickets 1 and 4 closed");

  assert.equal(runner.merges.length, 1);
  assert.deepEqual(runner.merges[0]!.branches.sort(), ["workbay/ticket-1", "workbay/ticket-2"]);
  assert.match(runner.merges[0]!.prompt, /^test -d .git \|\| test -f .git /);
  assert.ok(runner.reviews.every((prompt) => prompt.endsWith(" test -d .git || test -f .git")));
  const merges = (await git(repo, "log", "--merges", "--format=%s", "main")).stdout;
  assert.deepEqual(merges.split("\n").filter((line) => line !== "").sort(), ["Merge workbay/ticket-1", "Merge workbay/ticket-2", "merged before"]);

  for (const id of ["1", "4"]) {
    assert.equal(await branch(id), "", `branch of ${id} deleted`);
    await assert.rejects(access(join(worktree, id)), `worktree of ${id} removed`);
  }

  const two = await view("2");
  assert.equal(two.state, "open");
  assert.ok(two.comments.some((comment) => comment.body.includes("Which colour?")));
  await git(repo, "merge-base", "--is-ancestor", "workbay/ticket-2", "main");

  const three = await view("3");
  assert.equal(three.state, "open");
  assert.ok(three.comments.some((comment) => comment.body.includes("The shape is wrong.")));
  assert.notEqual(await branch("3"), "");
  await assert.rejects(git(repo, "merge-base", "--is-ancestor", "workbay/ticket-3", "main"));
  assert.equal((await git(join(worktree, "3"), "log", "-1", "--format=%s")).stdout.trim(), "feat: ticket 3", "the reviewer's commit is undone");
  assert.deepEqual(two.labels, ["ready"], "no stage changes");
});

test("a reviewer output without a verdict blocks the branch", () => {
  assert.deepEqual(verdictOf("Looks fine to me."), { sound: false, note: "the reviewer gave no verdict" });
  assert.deepEqual(verdictOf("<architecture> sound </architecture>"), { sound: true, note: "" });
});
