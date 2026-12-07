import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { WebSocket } from "ws";
import { signalOf, type AgentRun, type AgentRunner } from "../src/agent-runner.ts";
import { startDaemon, type Daemon, type TicketView } from "../src/daemon.ts";
import { makeHome } from "./stand.ts";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

const workflowSource = `import { defineWorkflow, localMd } from "workbay";

export default defineWorkflow({
  source: localMd({ dir: new URL("./tickets", import.meta.url).pathname }),
  stateOf: (ticket) => ticket.labels[0] ?? "needs-triage",
  roles: { implementer: { model: "claude-test-model", effort: "low" } },
  prompts: { implement: "Fix ticket #{{TICKET}}." },
  prepare: ["touch prepared.txt"],
});
`;

function git(cwd: string, ...args: string[]) {
  return exec("git", args, { cwd });
}

function workbay(env: Record<string, string>, ...args: string[]) {
  return exec(process.execPath, ["--import", "tsx", cli, ...args], { env: { ...process.env, ...env } });
}

/** A runner that plays a script instead of calling a model: it reads its ticket, commits and signals. */
class ScriptedRunner implements AgentRunner {
  runs: AgentRun[] = [];
  seen: { prepared: boolean; ticket: string }[] = [];

  async run(run: AgentRun) {
    this.runs.push(run);
    const { stdout: ticket } = await workbay(run.env, "task", "view", run.env.WORKBAY_TICKET!);
    const prepared = await readFile(join(run.cwd, "prepared.txt")).then(() => true, () => false);
    this.seen.push({ prepared, ticket });
    await writeFile(join(run.cwd, "fix.txt"), "fixed\n");
    await git(run.cwd, "add", "fix.txt");
    await git(run.cwd, "commit", "-q", "-m", "fix: the bug");
    await workbay(run.env, "task", "comment", run.env.WORKBAY_TICKET!, "--body", "Done.");
    return { output: "All good.\n<promise>COMPLETE</promise>", ...signalOf("<promise>COMPLETE</promise>") };
  }
}

let home: string;
let repo: string;
let daemon: Daemon;
const runner = new ScriptedRunner();

before(async () => {
  home = await makeHome();
  repo = join(await mkdtemp(join(tmpdir(), "workbay-project-")), "kappa");
  await mkdir(join(repo, ".workbay", "tickets"), { recursive: true });
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource);
  await writeFile(join(repo, ".gitignore"), ".workbay/\n");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  await git(repo, "add", ".gitignore");
  await git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "ignore");
  await git(repo, "config", "user.name", "t");
  await git(repo, "config", "user.email", "t@t");
  daemon = await startDaemon({ home, pollMs: 50, runner });
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
});
after(() => daemon.close());

test("task create, view, edit, block and comment go through the daemon", async () => {
  const env = { WORKBAY_HOME: home, WORKBAY_PROJECT: "kappa" };
  const body = join(home, "body.md");
  await writeFile(body, "Blocker body");
  const { stdout: blocker } = await workbay(env, "task", "create", "--title", "Blocker", "--body-file", body);
  const { stdout: created } = await workbay(env, "task", "create", "--title", "Other", "--body", "x", "--follow-up-of", blocker.trim());
  const id = created.trim();
  await writeFile(body, "New body");
  await workbay(env, "task", "edit", id, "--body-file", body);
  await workbay(env, "task", "block", id, blocker.trim());
  await workbay(env, "task", "comment", id, "--body", "A note");

  const { stdout } = await workbay(env, "task", "view", id, "--json");
  const ticket = JSON.parse(stdout) as { body: string; blockedBy: string[]; comments: { body: string }[] };
  assert.match(ticket.body, /New body/);
  assert.deepEqual(ticket.blockedBy, [blocker.trim()]);
  assert.deepEqual(ticket.comments.map((comment) => comment.body), ["A note"]);
  const { stdout: text } = await workbay(env, "task", "view", blocker.trim());
  assert.match(text, /Blocker body/);
});

test("a run makes a worktree on the ticket's branch, commits there, and ends with the agent's signal", async () => {
  const env = { WORKBAY_HOME: home, WORKBAY_PROJECT: "kappa" };
  const { stdout } = await workbay(env, "task", "create", "--title", "Fix the bug", "--body", "It breaks.");
  const id = stdout.trim();

  const socket = new WebSocket(`${daemon.url.replace("http", "ws")}/api/events`);
  const events: { type: string; event?: { type: string; status?: string; signal?: string; commits?: string[] } }[] = [];
  const ended = new Promise<void>((resolve) =>
    socket.on("message", (data) => {
      const message = JSON.parse(String(data));
      events.push(message);
      if (message.type === "run-event" && message.event.type === "run-end") resolve();
    }),
  );
  await new Promise((resolve) => socket.on("open", resolve));

  const response = await fetch(`${daemon.url}/api/projects/kappa/runs`, { method: "POST", body: JSON.stringify({ ticket: id }) });
  assert.equal(response.status, 202);
  const { id: runId } = (await response.json()) as { id: string };
  const active = (await (await fetch(`${daemon.url}/api/runs`)).json()) as { ticket: string; status: string }[];
  assert.deepEqual(active.map(({ ticket, status }) => ({ ticket, status })), [{ ticket: id, status: "running" }]);
  await ended;
  socket.close();

  const worktree = join(home, "worktrees", "kappa", id);
  const branch = `workbay/ticket-${id}`;
  const { stdout: log } = await git(repo, "log", "--format=%s", `main..${branch}`);
  assert.equal(log, "fix: the bug\n");
  assert.equal((await git(worktree, "branch", "--show-current")).stdout.trim(), branch);

  const [run] = runner.runs;
  assert.equal(run?.model, "claude-test-model");
  assert.equal(run?.effort, "low");
  assert.equal(run?.prompt, `Fix ticket #${id}.`);
  assert.deepEqual(runner.seen.map(({ prepared }) => prepared), [true]);
  assert.match(runner.seen[0]!.ticket, /Fix the bug/);

  const runEvents = events.filter((message) => message.type === "run-event").map((message) => message.event!);
  assert.deepEqual(
    runEvents.map((event) => event.type),
    ["run-start", "phase", "phase", "flag", "agent-start", "agent-end", "agent-commits", "run-end"],
  );
  assert.equal(runEvents.at(-1)?.status, "complete");
  assert.equal(runEvents.find((event) => event.type === "agent-end")?.signal, "COMPLETE");

  const db = new DatabaseSync(join(repo, ".workbay", "state", "workbay.db"));
  const row = db.prepare("SELECT ticket, status, branch, worktree, diff FROM runs WHERE id = ?").get(runId) as Record<string, string>;
  assert.deepEqual({ ...row, diff: undefined }, { ticket: id, status: "complete", branch, worktree, diff: undefined });
  assert.match(row.diff, /\+fixed/);
  const journal = db.prepare("SELECT event FROM run_events WHERE run = ? ORDER BY seq").all(runId) as { event: string }[];
  assert.deepEqual(journal.map((entry) => JSON.parse(entry.event).type), runEvents.map((event) => event.type));
  db.close();

  const ticket = await workbay(env, "task", "view", id, "--json");
  assert.deepEqual((JSON.parse(ticket.stdout) as { comments: { body: string }[] }).comments.map((comment) => comment.body), ["Done."]);
});

test("a running run shows in the Now strip and as the run substate on its node", async () => {
  const env = { WORKBAY_HOME: home, WORKBAY_PROJECT: "kappa" };
  const { stdout } = await workbay(env, "task", "create", "--title", "Slow", "--body", "Takes a while.");
  const id = stdout.trim();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const slow = runner.run.bind(runner);
  runner.run = async (run) => {
    await gate;
    return slow(run);
  };
  try {
    await fetch(`${daemon.url}/api/projects/kappa/runs`, { method: "POST", body: JSON.stringify({ ticket: id }) });
    const again = await fetch(`${daemon.url}/api/projects/kappa/runs`, { method: "POST", body: JSON.stringify({ ticket: id }) });
    assert.equal(again.status, 409);
    let view: TicketView | undefined;
    for (let tries = 0; tries < 100 && view?.substate === undefined; tries++) {
      const projects = (await (await fetch(`${daemon.url}/api/projects`)).json()) as { tickets: TicketView[] }[];
      view = projects[0]?.tickets.find((ticket) => ticket.id === id);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(view?.substate, "⚙ run");

    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(daemon.url);
      const chip = page.locator(`#now .run[data-ticket="${id}"]`);
      await chip.waitFor();
      assert.match((await chip.textContent()) ?? "", new RegExp(`kappa #${id} · ⚙ run · implementer`));
      const node = page.locator(`section[data-project="kappa"] .node[data-id="${id}"]`);
      assert.equal(await node.locator(".substate").textContent(), "⚙ run");
    } finally {
      await browser.close();
    }
  } finally {
    release();
    runner.run = slow;
  }
});

test("signalOf reads COMPLETE and NEEDS-HUMAN with its question", () => {
  assert.deepEqual(signalOf("done <promise>COMPLETE</promise>"), { signal: "COMPLETE" });
  assert.deepEqual(signalOf("<needs-human>Which API?</needs-human>\n<promise>NEEDS-HUMAN</promise>"), {
    signal: "NEEDS-HUMAN",
    question: "Which API?",
  });
  assert.deepEqual(signalOf("still working"), {});
});
