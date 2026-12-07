import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import type { AgentRunner } from "../src/agent-runner.ts";
import { startDaemon, type Daemon } from "../src/daemon.ts";
import type { InboxSection } from "../src/inbox.ts";
import type { RunView } from "../src/runs.ts";
import type { TicketInput } from "../src/sources/memory.ts";
import { FakeAdapter } from "./fake-pty.ts";
import { makeHome, makeProject, setTickets, ticket } from "./stand.ts";

const exec = promisify(execFile);
const git = (cwd: string, ...args: string[]) => exec("git", args, { cwd });

// Stage "watched" logs each on(event) call; stage "throwing" throws from its handlers and from inbox on ticket 4.
const workflowSource = `import { appendFileSync, readFileSync } from "node:fs";
import { defineWorkflow, memory } from "workbay";

const log = (key) => ({ ticket, event }) => appendFileSync(new URL("./calls.log", import.meta.url), JSON.stringify({ key, ticket: ticket.id, type: event.type ?? event.hook_event_name }) + "\\n");
const fail = () => { throw new Error("handler boom"); };

export default defineWorkflow({
  source: memory(() => JSON.parse(readFileSync(new URL("./tickets.json", import.meta.url), "utf8"))),
  stateOf: (ticket) => ticket.labels.find((label) => label.startsWith("stage:"))?.slice("stage:".length) ?? "watched",
  stages: {
    watched: {
      actions: { chat: { kind: "pty" } },
      on: { "run-end": log("run-end"), Stop: log("Stop") },
      inbox: (ticket) => ticket.labels.find((label) => label.startsWith("why:"))?.slice("why:".length),
    },
    throwing: {
      on: { "run-end": fail, "run-start": fail },
      inbox: (ticket) => { if (ticket.id === "4") throw new Error("inbox boom"); return "kept"; },
    },
  },
  roles: { implementer: { model: "implementer" } },
  prompts: { implement: "{{TICKET}}" },
});
`;

class FailingRunner implements AgentRunner {
  async run(): Promise<never> {
    throw new Error("boom");
  }
}

const tickets: TicketInput[] = [
  ticket("1", "Run me"),
  ticket("2", "Chat"),
  ticket("3", "Ruled", ["why:needs a look"]),
  ticket("4", "Bad rule", ["stage:throwing"]),
  ticket("5", "Good rule", ["stage:throwing"]),
];

let daemon: Daemon;
let repo: string;

before(async () => {
  repo = await makeProject("lambda", tickets);
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource);
  await writeFile(join(repo, ".gitignore"), ".workbay/\n");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "user.name", "t");
  await git(repo, "config", "user.email", "t@t");
  await git(repo, "add", ".gitignore");
  await git(repo, "commit", "-q", "-m", "init");
  daemon = await startDaemon({ home: await makeHome(), pollMs: 50, adapter: new FakeAdapter(), runner: new FailingRunner() });
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
});
after(() => daemon.close());

async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 250; tries++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function calls(): Promise<{ key: string; ticket: string; type: string }[]> {
  const text = await readFile(join(repo, ".workbay", "calls.log"), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function items(): Promise<string[]> {
  const sections = (await (await fetch(`${daemon.url}/api/inbox`)).json()) as InboxSection[];
  return (sections[0]?.items ?? []).map((item) => `${item.kind} #${item.ticket}: ${item.reason}`);
}

async function runEnded(id: string): Promise<RunView> {
  const run = (await (await fetch(`${daemon.url}/api/projects/lambda/runs`, { method: "POST", body: JSON.stringify({ ticket: id }) })).json()) as RunView;
  let ended: RunView | undefined;
  await until(async () => {
    const runs = (await (await fetch(`${daemon.url}/api/runs`)).json()) as RunView[];
    ended = runs.find((candidate) => candidate.id === run.id && candidate.status !== "running");
    return ended !== undefined;
  }, `the end of the run of #${id}`);
  return ended!;
}

test("a stage's inbox reason is a rule item; when the ticket changes and inbox gives none, the item goes", async () => {
  await until(async () => (await items()).some((item) => item.startsWith("rule #3")), "the rule item");
  assert.ok((await items()).includes("rule #3: needs a look"));
  await setTickets(repo, tickets.map((input) => (input.id === "3" ? { ...input, labels: [] } : input)));
  await until(async () => !(await items()).some((item) => item.startsWith("rule #3")), "the rule item to go");
});

test("an inbox that throws for one ticket leaves the other tickets' items in place", async () => {
  const listed = await items();
  assert.ok(listed.includes("rule #5: kept"));
  assert.ok(!listed.some((item) => item.startsWith("rule #4")));
});

test("the stage's on handler is called once with the ticket and the event when a run ends", async () => {
  const run = await runEnded("1");
  assert.equal(run.status, "failed");
  await until(async () => (await calls()).length > 0, "the run-end handler");
  assert.deepEqual(await calls(), [{ key: "run-end", ticket: "1", type: "run-end" }]);
});

test("an on handler that throws leaves the run's status as it would be", async () => {
  const run = await runEnded("5");
  assert.equal(run.status, "failed");
});

test("a session hook calls the stage's on handler of that hook once", async () => {
  const session = (await (await fetch(`${daemon.url}/api/projects/lambda/tickets/2/actions/chat`, { method: "POST" })).json()) as { id: string };
  const response = await fetch(`${daemon.url}/api/hooks`, { method: "POST", body: JSON.stringify({ session_id: session.id, hook_event_name: "Stop" }) });
  assert.equal(response.status, 200);
  await until(async () => (await calls()).some((call) => call.key === "Stop"), "the Stop handler");
  assert.deepEqual((await calls()).filter((call) => call.key === "Stop"), [{ key: "Stop", ticket: "2", type: "Stop" }]);
});
