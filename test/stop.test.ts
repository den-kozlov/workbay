import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import type { AgentRun, AgentRunner } from "../src/agent-runner.ts";
import { startDaemon, type Daemon, type ExecutorView } from "../src/daemon.ts";
import { preflight } from "../src/preflight.ts";
import { makeHome, makeProject } from "./stand.ts";

const exec = promisify(execFile);
const git = (cwd: string, ...args: string[]) => exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });

const workflowSource = (ids: string[]) => `import { defineWorkflow, memory } from "workbay";

export default defineWorkflow({
  source: memory(${JSON.stringify(ids)}.map((id) => ({ id, title: "T" + id, labels: ["ready-for-agent"] }))),
  stateOf: (ticket) => ticket.labels[0] ?? "needs-triage",
  roles: { planner: { model: "planner" }, implementer: { model: "implementer" }, merger: { model: "merger" } },
  prompts: { plan: "Plan these: {{TICKETS}}", implement: "{{TICKET}}", merge: "{{BRANCHES}}" },
  executor: { ready: "ready-for-agent", parallelism: 2 },
});
`;

/** Each implementer commits, then waits for `release` or for the hard stop to cut it; the merger merges with git. */
class ScriptedRunner implements AgentRunner {
  implemented: { ticket: string; log: string }[] = [];
  merges: string[][] = [];
  plans = 0;
  release = Promise.withResolvers<void>();
  /** After the release, a pass adds no commit: the branch is done. */
  released = false;
  constructor(private readonly repo: string) {}

  async run(run: AgentRun) {
    if (run.model === "planner") {
      this.plans++;
      const ready = (JSON.parse(run.prompt.slice("Plan these: ".length)) as { id: string }[]).map((ticket) => ({ id: ticket.id }));
      return { output: `<plan>${JSON.stringify({ issues: ready })}</plan>` };
    }
    if (run.model === "merger") {
      const branches = (JSON.parse(run.prompt) as { branch: string }[]).map(({ branch }) => branch);
      this.merges.push(branches);
      for (const branch of branches) await git(this.repo, "merge", "-q", "--no-ff", branch, "-m", `Merge ${branch}`);
      return { output: "" };
    }
    const ticket = run.prompt;
    const log = (await git(run.cwd, "log", "--format=%s")).stdout;
    this.implemented.push({ ticket, log });
    if (this.released) return { output: "", signal: "COMPLETE" as const };
    await writeFile(join(run.cwd, `t${ticket}-${this.implemented.length}.txt`), ticket);
    await git(run.cwd, "add", ".");
    await git(run.cwd, "commit", "-q", "-m", `feat: ticket ${ticket} pass ${this.implemented.length}`);
    await new Promise<void>((resolve, reject) => {
      void this.release.promise.then(resolve);
      if (run.signal?.aborted) reject(new Error("cut"));
      run.signal?.addEventListener("abort", () => reject(new Error("cut")));
    });
    return { output: "", signal: "COMPLETE" as const };
  }
}

const daemons: Daemon[] = [];
after(() => Promise.all(daemons.map((daemon) => daemon.close())));

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 500; tries++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function repoWith(ids: string[]): Promise<string> {
  const repo = await makeProject("omega", []);
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource(ids));
  await writeFile(join(repo, ".gitignore"), ".workbay/\n");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "add", ".gitignore");
  await git(repo, "commit", "-q", "-m", "init");
  return repo;
}

async function stand(ids: string[], options: { preflight?: (repo: string, config: never) => Promise<string[]> } = {}) {
  const home = await makeHome();
  const repo = await repoWith(ids);
  const runner = new ScriptedRunner(repo);
  const daemon = await startDaemon({ home, pollMs: 50, idleMs: 20, runner, limits: async () => undefined, preflight: async () => [], ...options });
  daemons.push(daemon);
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
  const api = (path: string, body?: unknown) =>
    fetch(`${daemon.url}/api/projects/omega/executor${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  return {
    home,
    repo,
    runner,
    daemon,
    start: () => api("/start", {}),
    stop: (mode: "soft" | "hard") => api("/stop", { mode }),
    executor: async () => (await (await api("")).json()) as ExecutorView,
  };
}

const branchExists = (repo: string, ticket: string) => git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/workbay/ticket-${ticket}`).then(() => true, () => false);

test("the executor waits for the operator: it starts on start, not on its own", async () => {
  const { runner, start, executor } = await stand(["1"]);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(runner.plans, 0);
  assert.equal((await executor()).status, "stopped");
  assert.equal((await start()).status, 202);
  assert.equal((await start()).status, 409, "a second start is refused");
  await until(() => runner.implemented.length === 1, "the implementer");
  assert.equal((await executor()).status, "running");
  runner.release.resolve();
});

test("two starts at once: one 202, one 409, and the planner runs once", async () => {
  const { runner, start } = await stand(["1"]);
  const statuses = (await Promise.all([start(), start()])).map(({ status }) => status).sort();
  assert.deepEqual(statuses, [202, 409]);
  await until(() => runner.implemented.length === 1, "the implementer");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(runner.plans, 1);
  runner.release.resolve();
});

test("soft stop: no new agent starts, the running ones finish, the merge runs, the executor stops", async () => {
  const { repo, runner, start, stop, executor } = await stand(["1", "2", "3"]);
  await start();
  await until(() => runner.implemented.length === 2, "two implementers");
  assert.equal((await stop("soft")).status, 202);
  assert.equal((await executor()).status, "stopping");
  runner.release.resolve();
  await until(async () => (await executor()).status === "stopped", "the executor stopped");

  assert.deepEqual(runner.implemented.map(({ ticket }) => ticket).sort(), ["1", "2"], "ticket 3 never started");
  assert.deepEqual(runner.merges.map((branches) => branches.sort()), [["workbay/ticket-1", "workbay/ticket-2"]]);
  const merges = (await git(repo, "log", "--merges", "--format=%s", "main")).stdout;
  assert.match(merges, /Merge workbay\/ticket-1/);
  assert.match(merges, /Merge workbay\/ticket-2/);
  assert.equal(runner.plans, 1, "no planner after the stop");
});

test("hard stop cuts the agents and merges nothing; the next start goes on on the branches and skips what is merged", async () => {
  const { home, repo, runner, start, stop, executor } = await stand(["1", "2"]);
  await start();
  await until(() => runner.implemented.length === 2, "two implementers");
  assert.equal((await stop("hard")).status, 202);
  await until(async () => (await executor()).status === "stopped", "the executor stopped");

  assert.deepEqual(runner.merges, [], "no merge after a hard stop");
  for (const ticket of ["1", "2"]) {
    assert.ok(await branchExists(repo, ticket), `branch of ${ticket} kept`);
    await access(join(home, "worktrees", "omega", ticket));
  }

  // The operator merged ticket 2 by hand before starting again.
  await git(repo, "merge", "-q", "--no-ff", "workbay/ticket-2", "-m", "merged by hand");
  runner.released = true;
  runner.release.resolve();
  assert.equal((await start()).status, 202);
  const mainMerges = async () => (await git(repo, "log", "--merges", "--format=%s", "main")).stdout.split("\n").filter((line) => line !== "");
  await until(async () => (await mainMerges()).length === 2, "the merge of the second start");

  const resumed = runner.implemented.slice(2);
  assert.deepEqual(resumed.map(({ ticket }) => ticket).sort(), ["1", "2"]);
  for (const { ticket, log } of resumed) assert.match(log, new RegExp(`feat: ticket ${ticket} pass`), `ticket ${ticket} goes on on its branch`);
  assert.deepEqual(runner.merges, [["workbay/ticket-1"]], "the merged branch is not merged again");
  assert.deepEqual((await mainMerges()).sort(), ["Merge workbay/ticket-1", "merged by hand"]);
});

/** A `gh` on PATH that answers `gh auth status` with the exit code. */
async function fakeGhBin(code: number): Promise<string> {
  const bin = await mkdtemp(join(tmpdir(), "workbay-bin-"));
  await writeFile(join(bin, "gh"), `#!/bin/sh\necho "not logged in" >&2\nexit ${code}\n`);
  await chmod(join(bin, "gh"), 0o755);
  return bin;
}

test("a failed preflight names each problem in the API and leaves the executor stopped", async () => {
  const env = { PATH: `${await fakeGhBin(1)}:${process.env.PATH}` };
  const { repo, runner, start, executor } = await stand(["1"], { preflight: (repo, config) => preflight(repo, config, env) });
  await writeFile(join(repo, "dirty.txt"), "x");
  const head = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
  await writeFile(join(repo, ".git", "MERGE_HEAD"), head);
  await writeFile(join(repo, ".git", "workbay-executor.lock"), String(process.pid));

  const response = await start();
  assert.equal(response.status, 422);
  const { status, problems = [] } = await executor();
  assert.equal(status, "stopped");
  for (const problem of [/working tree is not clean/, /no Claude token/, /gh is not logged in/, /another run holds the lock/, /a merge is in progress/, /docs\/agents\/\*\.md is missing/, /triage-labels\.md is missing/]) {
    assert.ok(problems.some((text) => problem.test(text)), `${problem} in ${problems.join(" | ")}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(runner.plans, 0);
});

test("preflight passes on a sound repo and catches a ready label triage does not know", async () => {
  const repo = await repoWith(["1"]);
  const env = { PATH: `${await fakeGhBin(0)}:${process.env.PATH}`, CLAUDE_CODE_OAUTH_TOKEN: "token" };
  const config = { executor: { ready: "ready-for-agent" } };
  await mkdir(join(repo, "docs", "agents"), { recursive: true });
  await writeFile(join(repo, "docs", "agents", "triage-labels.md"), "| Role | Label |\n| ready | `ready-for-agent` |\n");
  await git(repo, "add", "docs");
  await git(repo, "commit", "-q", "-m", "docs");
  assert.deepEqual(await preflight(repo, config, env), []);
  // A lock left by a dead process does not count.
  await writeFile(join(repo, ".git", "workbay-executor.lock"), "999999999");
  assert.deepEqual(await preflight(repo, config, env), []);

  const problems = await preflight(repo, { executor: { ready: "agent-ready" } }, env);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /does not name the executor's ready label `agent-ready`/);
});
