import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import type { AgentOutcome, AgentRun, AgentRunner } from "../src/agent-runner.ts";
import { startDaemon, type Daemon, type TicketView } from "../src/daemon.ts";
import type { InboxItem, InboxSection } from "../src/inbox.ts";
import { makeHome } from "./stand.ts";

const exec = promisify(execFile);
const git = (cwd: string, ...args: string[]) => exec("git", args, { cwd });

const workflowSource = `import { defineWorkflow, localMd } from "workbay";

export default defineWorkflow({
  source: localMd({ dir: new URL("./tickets", import.meta.url).pathname }),
  stateOf: (ticket) => ticket.labels[0] ?? "needs-triage",
  roles: { implementer: { model: "implementer" } },
  prompts: { implement: "Fix #{{TICKET}}.\\n\\n{{AUTONOMY}}" },
  executor: { ready: "ready-for-agent", largeChange: 5 },
});
`;

/** Each run adds `lines` lines to a test file and ends without a signal, so the ticket runs again. */
class TestTouchingRunner implements AgentRunner {
  prompts: string[] = [];
  lines = 2;

  async run(run: AgentRun): Promise<AgentOutcome> {
    this.prompts.push(run.prompt);
    await mkdir(join(run.cwd, "test"), { recursive: true });
    await appendFile(join(run.cwd, "test", "a.test.ts"), "x\n".repeat(this.lines));
    await git(run.cwd, "add", ".");
    await git(run.cwd, "commit", "-q", "-m", "wip");
    return { output: "" };
  }
}

let daemon: Daemon;
let repo: string;
let home: string;
const runner = new TestTouchingRunner();

before(async () => {
  repo = join(await mkdtemp(join(tmpdir(), "workbay-project-")), "tau");
  await mkdir(join(repo, ".workbay", "tickets"), { recursive: true });
  await writeFile(join(repo, ".workbay", "tickets", "1.md"), '---\ntitle: Loop\nstatus: open\nlabels: ["ready-for-agent"]\n---\n');
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource);
  await writeFile(join(repo, ".gitignore"), ".workbay/\n");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "user.name", "t");
  await git(repo, "config", "user.email", "t@t");
  await git(repo, "add", ".gitignore");
  await git(repo, "commit", "-q", "-m", "init");
  home = await makeHome();
  daemon = await startDaemon({ home, pollMs: 50, runner });
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
});
after(() => daemon.close());

async function run(): Promise<void> {
  const response = await fetch(`${daemon.url}/api/projects/tau/runs`, { method: "POST", body: JSON.stringify({ ticket: "1" }) });
  assert.equal(response.status, 202);
  for (let tries = 0; tries < 250; tries++) {
    if (((await (await fetch(`${daemon.url}/api/runs`)).json()) as unknown[]).length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("the run did not end");
}

async function restart(): Promise<void> {
  await daemon.close();
  daemon = await startDaemon({ home, pollMs: 50, runner });
}

async function dismiss(item: InboxItem | undefined): Promise<void> {
  assert.equal((await fetch(`${daemon.url}/api/inbox/${encodeURIComponent(item!.id)}/dismiss`, { method: "POST" })).status, 200);
}

async function items(): Promise<InboxItem[]> {
  return ((await (await fetch(`${daemon.url}/api/inbox`)).json()) as InboxSection[]).flatMap((section) => section.items);
}

async function treeFlags(): Promise<string[] | undefined> {
  const [project] = (await (await fetch(`${daemon.url}/api/projects`)).json()) as { tickets: TicketView[] }[];
  return project?.tickets.find((ticket) => ticket.id === "1")?.flags;
}

/** The tree catches up with a run on the poll after it ends. */
async function treeFlagsBecome(expected: string[] | undefined): Promise<void> {
  for (let tries = 0; tries < 100 && JSON.stringify(await treeFlags()) !== JSON.stringify(expected); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await treeFlags(), expected);
}

test("the implementer brief says when to stop and ask, with the workflow's size threshold", async () => {
  await run();
  assert.match(runner.prompts[0]!, /^Fix #1\.\n\n## When to stop and ask\n/);
  for (const reason of [/contradicts itself/, /outside the ticket's scope/, /irreversible/, /over 5 changed lines/, /<promise>NEEDS-HUMAN<\/promise>/]) assert.match(runner.prompts[0]!, reason);
  assert.equal(await treeFlags(), undefined);
  assert.deepEqual(await items(), []);
});

test("a fix run that changes tests and grows large is flagged in the tree and the inbox", async () => {
  runner.lines = 10;
  await run();
  const flags = ["tests changed in a fix run", "large change: 10 lines changed, over 5"];
  await treeFlagsBecome(flags);
  const [flag] = await items();
  assert.deepEqual({ kind: flag?.kind, ticket: flag?.ticket, reason: flag?.reason }, { kind: "flag", ticket: "1", reason: flags.join("; ") });

  await restart();
  assert.deepEqual(await items(), [flag]);
  await treeFlagsBecome(flags);

  await dismiss(flag);
  assert.deepEqual(await items(), []);
  await treeFlagsBecome(undefined);
  await restart();
  assert.deepEqual(await items(), []);
  await treeFlagsBecome(undefined);
});

test("after three fix runs the ticket goes to the inbox", async () => {
  runner.lines = 1;
  await run();
  assert.equal((await items()).some((item) => item.kind === "loop"), false);
  await run();
  const loop = (await items()).find((item) => item.kind === "loop");
  assert.deepEqual({ ticket: loop?.ticket, reason: loop?.reason }, { ticket: "1", reason: "3 fix runs; the executor leaves it to you" });
});

test("a loop survives a restart, the executor leaves its ticket alone, and a dismissed loop counts fix runs from the dismissal", async () => {
  const loop = (await items()).find((item) => item.kind === "loop");
  await restart();
  assert.deepEqual((await items()).find((item) => item.kind === "loop"), loop);
  const runs = runner.prompts.length;
  await fetch(`${daemon.url}/api/projects/tau/executor/start`, { method: "POST" });
  await new Promise((resolve) => setTimeout(resolve, 500));
  await fetch(`${daemon.url}/api/projects/tau/executor/stop`, { method: "POST" });
  assert.equal(runner.prompts.length, runs);

  await dismiss(loop);
  await restart();
  await run();
  await restart();
  await run();
  assert.equal((await items()).some((item) => item.kind === "loop"), false);
  await run();
  const next = (await items()).find((item) => item.kind === "loop");
  assert.deepEqual({ ticket: next?.ticket, reason: next?.reason }, { ticket: "1", reason: "3 fix runs; the executor leaves it to you" });
});
