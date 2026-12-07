import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { startDaemon, type Daemon, type SessionContext } from "../src/daemon.ts";
import type { HistoryEntry } from "../src/runs.ts";
import type { SessionView } from "../src/sessions.ts";
import { FakeAdapter } from "./fake-pty.ts";
import { makeHome, makeProject, ticket } from "./stand.ts";

const workflowSource = `import { readFileSync } from "node:fs";
import { defineWorkflow, memory } from "workbay";

export default defineWorkflow({
  source: memory(() => JSON.parse(readFileSync(new URL("./tickets.json", import.meta.url), "utf8"))),
  stateOf: () => "needs-triage",
  stages: {
    "needs-triage": {
      actions: { triage: { label: "Triage", kind: "pty", prompt: "Triage {{TICKET}}.", cwd: "docs" } },
    },
  },
});
`;

let home: string;
let repo: string;
let daemon: Daemon;
let adapter: FakeAdapter;

async function boot(): Promise<void> {
  adapter = new FakeAdapter();
  daemon = await startDaemon({ home, pollMs: 50, adapter });
}

before(async () => {
  home = await makeHome();
  repo = await makeProject("tau", [ticket("1", "Resume me")]);
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource);
  await boot();
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
});
after(() => daemon.close());

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

async function post(path: string): Promise<Response> {
  return fetch(`${daemon.url}${path}`, { method: "POST" });
}

async function history(): Promise<HistoryEntry[]> {
  return (await (await fetch(`${daemon.url}/api/projects/tau/tickets/1/history`)).json()) as HistoryEntry[];
}

test("Resume runs claude --resume in the same cwd, on the same ticket, one active session at a time", async () => {
  const started = (await (await post("/api/projects/tau/tickets/1/actions/triage")).json()) as SessionView;
  assert.equal((await post(`/api/sessions/${started.id}/resume`)).status, 409, "a running session is not resumed");
  adapter.ptys[0]!.exit(0);
  await settle();

  const resumed = await post(`/api/sessions/${started.id}/resume`);
  assert.equal(resumed.status, 201);
  const view = (await resumed.json()) as SessionView;
  assert.equal(view.status, "running");
  assert.equal(view.ticket, "1");
  const [first, second] = adapter.ptys;
  assert.equal(second!.spawn.resume, true);
  assert.equal(second!.spawn.sessionId, started.id);
  assert.equal(second!.spawn.cwd, first!.spawn.cwd);
  assert.equal(second!.spawn.cwd, join(repo, "docs"));
  assert.equal(second!.spawn.prompt, undefined);

  const another = await post("/api/projects/tau/tickets/1/actions/triage");
  assert.equal(another.status, 409, "the resumed session is the ticket's active one");
  second!.exit(1);
  await settle();

  const rows = await history();
  assert.deepEqual(
    rows.map(({ kind, type, status }) => ({ kind, type, status })),
    [{ kind: "session", type: "triage", status: "failed" }],
  );
  assert.equal(typeof rows[0]!.startedAt, "string");
  assert.equal(typeof rows[0]!.endedAt, "string");
  const context = (await (await fetch(`${daemon.url}/api/sessions/${started.id}/context`)).json()) as SessionContext;
  assert.deepEqual(context.history, rows);
});

test("after a restart the sessions come back from SQLite; the ones the daemon died with are closed", async () => {
  const started = (await (await post("/api/projects/tau/tickets/1/actions/triage")).json()) as SessionView;
  adapter.ptys.at(-1)!.emit("before the crash");
  await settle();
  await daemon.close();
  // A crash leaves the row running: close() records the end, so the test puts it back.
  const db = new DatabaseSync(join(repo, ".workbay", "state", "workbay.db"));
  db.prepare("UPDATE runs SET status = 'running', ended_at = NULL WHERE id = ?").run(started.id);
  db.close();

  await boot();
  const sessions = (await (await fetch(`${daemon.url}/api/sessions`)).json()) as SessionView[];
  const restored = sessions.find((session) => session.id === started.id);
  assert.equal(restored?.status, "failed");
  assert.equal(restored?.error, "the daemon stopped");
  assert.equal(sessions.length, 2);
  assert.ok((await history()).every((entry) => entry.status !== "running"));

  assert.equal((await post(`/api/sessions/${started.id}/resume`)).status, 201);
  assert.equal(adapter.ptys[0]!.spawn.resume, true);
  assert.equal(adapter.ptys[0]!.spawn.cwd, join(repo, "docs"));
});

test("the session tab shows the ticket's history and resumes a closed session with its button", async () => {
  const sessions = (await (await fetch(`${daemon.url}/api/sessions`)).json()) as SessionView[];
  const running = sessions.find((session) => session.status === "running")!;
  adapter.ptys.at(-1)!.exit(0);
  await settle();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`${daemon.url}${running.url}`);
    const panel = page.locator("#context");
    await panel.locator(".history .entry").first().waitFor();
    assert.equal(await panel.locator(".history .entry").count(), 2);
    assert.match((await panel.locator(".history .entry").first().textContent()) ?? "", /^session · triage · exited · /);
    const spawned = adapter.ptys.length;
    await panel.locator("button.resume").click();
    await panel.locator("button.resume").and(page.locator("[hidden]")).waitFor({ state: "attached" });
    assert.equal(adapter.ptys.length, spawned + 1);
    assert.equal(adapter.ptys.at(-1)!.spawn.sessionId, running.id);
  } finally {
    await browser.close();
  }
});
