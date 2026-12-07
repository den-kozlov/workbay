import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import type { AgentRun, AgentRunner } from "../src/agent-runner.ts";
import { startDaemon, type Daemon } from "../src/daemon.ts";
import type { InboxSection } from "../src/inbox.ts";
import type { TicketInput } from "../src/sources/memory.ts";
import { FakeAdapter } from "./fake-pty.ts";
import { makeHome, makeProject, setTickets, ticket } from "./stand.ts";

const exec = promisify(execFile);
const git = (cwd: string, ...args: string[]) => exec("git", args, { cwd });

const workflowSource = (priority = "") => `import { readFileSync } from "node:fs";
import { defineWorkflow, memory } from "workbay";

export default defineWorkflow({
  source: memory(() => JSON.parse(readFileSync(new URL("./tickets.json", import.meta.url), "utf8"))),
  stateOf: () => "needs-triage",
  stages: { "needs-triage": { actions: { chat: { kind: "pty" } } } },
  roles: { implementer: { model: "implementer" } },
  prompts: { implement: "{{TICKET}}" },
  ${priority}
});
`;

/** Ticket 1's run leaves an uncommitted file and is cut; ticket 4's run fails at once. */
class FailingRunner implements AgentRunner {
  async run(run: AgentRun): Promise<never> {
    if (run.prompt === "1") {
      await writeFile(join(run.cwd, "half.txt"), "half done\n");
      throw new Error("cut");
    }
    throw new Error("boom");
  }
}

const tickets: TicketInput[] = [
  ticket("1", "Foundation"),
  { ...ticket("2", "Walls"), blockedBy: ["1"] },
  { ...ticket("3", "Loose end"), body: "Follow-up of #1." },
  ticket("4", "Alone"),
  ticket("5", "Chat"),
];

let daemon: Daemon;
let repo: string;
let other: string;
let home: string;
const adapter = new FakeAdapter();

before(async () => {
  repo = await makeProject("iota", tickets);
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource());
  await writeFile(join(repo, ".gitignore"), ".workbay/\n");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "user.name", "t");
  await git(repo, "config", "user.email", "t@t");
  await git(repo, "add", ".gitignore");
  await git(repo, "commit", "-q", "-m", "init");
  other = await makeProject("kappa", [ticket("1", "Chat"), { ...ticket("2", "Later"), body: "Follow-up of #1." }]);
  await writeFile(join(other, ".workbay", "workflow.ts"), workflowSource(`priority: (item) => (item.kind === "follow-up" ? 10 : 0),`));
  home = await makeHome();
  daemon = await startDaemon({ home, pollMs: 50, adapter, runner: new FailingRunner() });
  for (const path of [repo, other]) await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path }) });
});
after(() => daemon.close());

async function inbox(): Promise<InboxSection[]> {
  return (await fetch(`${daemon.url}/api/inbox`)).json() as Promise<InboxSection[]>;
}

async function itemsOf(project: string): Promise<string[]> {
  const section = (await inbox()).find((candidate) => candidate.project === project);
  return (section?.items ?? []).map((item) => `${item.kind} #${item.ticket}`);
}

async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 250; tries++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function startChat(project: string, id: string): Promise<string> {
  const response = await fetch(`${daemon.url}/api/projects/${project}/tickets/${id}/actions/chat`, { method: "POST" });
  return ((await response.json()) as { id: string }).id;
}

function hook(session: string, event: string): Promise<Response> {
  return fetch(`${daemon.url}/api/hooks`, { method: "POST", body: JSON.stringify({ session_id: session, hook_event_name: event }) });
}

function startRun(id: string): Promise<Response> {
  return fetch(`${daemon.url}/api/projects/iota/runs`, { method: "POST", body: JSON.stringify({ ticket: id }) });
}

test("the inbox gathers waiting sessions, failures and follow-ups, in the default order, and drops each when its cause is gone", async () => {
  await until(async () => (await itemsOf("iota")).length === 1, "the follow-up");
  assert.deepEqual(await itemsOf("iota"), ["follow-up #3"]);

  await startRun("4");
  await until(async () => (await itemsOf("iota")).length === 2, "the failure of #4");
  await startRun("1");
  await until(async () => (await itemsOf("iota")).length === 3, "the failure of #1");
  const session = await startChat("iota", "5");
  await hook(session, "Stop");

  assert.deepEqual(await itemsOf("iota"), ["waiting #5", "failure #1", "failure #4", "follow-up #3"]);
  const [section] = await inbox();
  const cut = section!.items[1]!;
  assert.deepEqual([cut.project, cut.title, cut.blocking, cut.reason], ["iota", "Foundation", 1, "cut"]);
  assert.equal(section!.items[0]!.url, `/sessions/${session}`);

  await hook(session, "UserPromptSubmit");
  const failure4 = section!.items.find((item) => item.ticket === "4")!;
  assert.equal((await fetch(`${daemon.url}/api/inbox/${encodeURIComponent(failure4.id)}/dismiss`, { method: "POST" })).status, 200);
  await setTickets(repo, tickets.map((input) => (input.id === "3" ? { ...input, state: "closed" } : input)));
  await until(async () => (await itemsOf("iota")).length === 1, "the cleared items");
  assert.deepEqual(await itemsOf("iota"), ["failure #1"]);
});

test("an interrupted run commits its WIP on the ticket's branch and keeps the worktree", async () => {
  const { stdout } = await git(repo, "log", "-1", "--format=%s", "workbay/ticket-1");
  assert.match(stdout, /^WIP: interrupted run /);
  const { stdout: files } = await git(repo, "show", "--name-only", "--format=", "workbay/ticket-1");
  assert.equal(files.trim(), "half.txt");
  const { stdout: worktrees } = await git(repo, "worktree", "list");
  assert.match(worktrees, /workbay\/ticket-1/);
});

test("a project's workflow priority overrides the default order", async () => {
  const session = await startChat("kappa", "1");
  await hook(session, "Stop");
  assert.deepEqual(await itemsOf("kappa"), ["follow-up #2", "waiting #1"]);
});

test("a session's API error is a failure in the inbox until the operator submits a prompt", async () => {
  const [session] = ((await (await fetch(`${daemon.url}/api/sessions`)).json()) as { id: string; project: string }[]).filter((view) => view.project === "kappa");
  await hook(session!.id, "StopFailure");
  assert.deepEqual(await itemsOf("kappa"), ["follow-up #2", "failure #1"]);
  assert.equal((await fetch(`${daemon.url}/api/sessions/${session!.id}/resume`, { method: "POST" })).status, 409);
  await hook(session!.id, "UserPromptSubmit");
  assert.deepEqual(await itemsOf("kappa"), ["follow-up #2"]);
});

async function restart(): Promise<void> {
  await daemon.close();
  daemon = await startDaemon({ home, pollMs: 50, adapter, runner: new FailingRunner() });
}

test("failures and dismissed follow-ups survive a restart; a new run or a dismiss clears a failure for good", async () => {
  const before = (await inbox()).find((section) => section.project === "iota")!.items.find((item) => item.kind === "failure")!;
  // Ticket 2's run was running when the daemon died: close() records no end for it, so the test puts one in.
  const db = new DatabaseSync(join(repo, ".workbay", "state", "workbay.db"));
  db.prepare("INSERT INTO runs (id, project, ticket, mode, role, status, started_at) VALUES ('orphan', 'iota', '2', 'sdk', 'implementer', 'running', ?)").run(new Date().toISOString());
  db.close();
  const followUp = (await inbox()).find((section) => section.project === "kappa")!.items.find((item) => item.kind === "follow-up")!;
  assert.equal((await fetch(`${daemon.url}/api/inbox/${encodeURIComponent(followUp.id)}/dismiss`, { method: "POST" })).status, 200);

  // The chats end before the restart; a session the daemon dies with would be a failure too.
  for (const pty of adapter.ptys) pty.exit(0);
  await restart();
  await until(async () => (await itemsOf("iota")).length === 2, "the failures after the restart");
  const items = (await inbox()).find((section) => section.project === "iota")!.items;
  assert.deepEqual(items.map((item) => `${item.kind} #${item.ticket}`), ["failure #1", "failure #2"]);
  assert.deepEqual([items[0]!.id, items[0]!.reason], [before.id, before.reason]);
  assert.equal(items[1]!.reason, "the daemon stopped");
  assert.deepEqual(await itemsOf("kappa"), []);

  assert.equal((await fetch(`${daemon.url}/api/inbox/${encodeURIComponent(items[1]!.id)}/dismiss`, { method: "POST" })).status, 200);
  assert.equal((await fetch(`${daemon.url}/api/inbox/failure:nope/dismiss`, { method: "POST" })).status, 404);
  await startRun("1");
  // Ticket 1's new run fails too: the old failure goes, the new one stands.
  await until(async () => (await inbox()).find((section) => section.project === "iota")?.items[0]?.id !== before.id, "the new run");
  await restart();
  await until(async () => (await itemsOf("iota")).length === 1, "the inbox after the restart");
  const [left] = (await inbox()).find((section) => section.project === "iota")!.items;
  assert.equal(left!.ticket, "1");
  assert.notEqual(left!.id, before.id);
});
