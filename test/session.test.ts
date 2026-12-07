import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { WebSocket } from "ws";
import { startDaemon, type Daemon, type TicketView } from "../src/daemon.ts";
import { launchSettings, projectSettings, type SessionView } from "../src/sessions.ts";
import { FakeAdapter } from "./fake-pty.ts";
import { makeHome, makeProject, ticket } from "./stand.ts";

const workflowSource = `import { readFileSync } from "node:fs";
import { defineWorkflow, memory } from "workbay";

export default defineWorkflow({
  source: memory(() => JSON.parse(readFileSync(new URL("./tickets.json", import.meta.url), "utf8"))),
  stateOf: () => "needs-triage",
  stages: {
    "needs-triage": {
      actions: { triage: { label: "Triage", kind: "pty", prompt: "Read ticket {{TICKET}} and triage it, ask me first.", model: "claude-test" } },
    },
  },
});
`;

let daemon: Daemon;
let repo: string;
const adapter = new FakeAdapter();

before(async () => {
  const home = await makeHome();
  repo = await makeProject("sigma", [ticket("1", "Triage me"), ticket("2", "Other"), ticket("3", "Hooked"), ticket("4", "Quiet"), ticket("5", "Malformed")]);
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource);
  daemon = await startDaemon({ home, pollMs: 50, adapter });
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
});
after(() => daemon.close());

function startTriage(id: string) {
  return fetch(`${daemon.url}/api/projects/sigma/tickets/${id}/actions/triage`, { method: "POST" });
}

function terminal(id: string) {
  const socket = new WebSocket(`${daemon.url.replace("http", "ws")}/api/sessions/${id}/pty`);
  let output = "";
  socket.on("message", (data) => {
    const message = JSON.parse(String(data)) as { type: string; data?: string };
    if (message.type === "data") output += message.data;
  });
  const seen = (text: string) =>
    new Promise<void>((resolve) => {
      const check = () => (output.includes(text) ? resolve() : socket.once("message", check));
      check();
    });
  return { socket, seen, opened: new Promise((resolve) => socket.on("open", resolve)) };
}

test("a pty action starts the agent in a daemon PTY, records the session and allows one per ticket", async () => {
  const response = await startTriage("1");
  assert.equal(response.status, 201);
  const session = (await response.json()) as { id: string; url: string; title: string; status: string };
  assert.equal(session.status, "running");
  assert.equal(session.title, "sigma · #1 · triage · running");
  assert.equal(session.url, `/sessions/${session.id}`);

  const pty = adapter.ptys[0]!;
  assert.equal(pty.spawn.cwd, repo);
  assert.equal(pty.spawn.prompt, "Read ticket 1 and triage it, ask me first.");
  assert.equal(pty.spawn.model, "claude-test");
  assert.equal(pty.spawn.env.WORKBAY_TICKET, "1");

  const again = await startTriage("1");
  assert.equal(again.status, 409);
  assert.match(((await again.json()) as { error: string }).error, /ticket 1 already has an active session/);
  assert.equal((await startTriage("2")).status, 201);

  const first = terminal(session.id);
  await first.opened;
  await first.seen("welcome");
  first.socket.send(JSON.stringify({ type: "input", data: "yes" }));
  await first.seen("echo:yes");
  assert.deepEqual(pty.written, ["yes"]);
  first.socket.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(adapter.ptys.length, 2, "closing the tab spawns nothing and kills nothing");

  const second = terminal(session.id);
  await second.seen("welcome\r\necho:yes");
  second.socket.close();

  let view: TicketView | undefined;
  for (let tries = 0; tries < 100 && view?.substate === undefined; tries++) {
    const projects = (await (await fetch(`${daemon.url}/api/projects`)).json()) as { tickets: TicketView[] }[];
    view = projects[0]?.tickets.find((candidate) => candidate.id === "1");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(view?.substate, "▶ session");

  assert.equal(await readFile(join(repo, ".workbay", "state", ".gitignore"), "utf8"), "*\n");
  const db = new DatabaseSync(join(repo, ".workbay", "state", "workbay.db"));
  const row = db.prepare("SELECT project, ticket, mode, role, status, started_at, log FROM runs WHERE id = ?").get(session.id) as Record<string, string>;
  assert.deepEqual({ ...row, started_at: typeof row.started_at }, {
    project: "sigma",
    ticket: "1",
    mode: "pty",
    role: "triage",
    status: "running",
    started_at: "string",
    log: join(repo, ".workbay", "state", "sessions", `${session.id}.log`),
  });

  pty.exit(0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const ended = db.prepare("SELECT status, ended_at FROM runs WHERE id = ?").get(session.id) as Record<string, string>;
  assert.equal(ended.status, "exited");
  assert.equal(typeof ended.ended_at, "string");
  db.close();
  assert.match(await readFile(row.log, "utf8"), /welcome\r\necho:yes/);
  assert.equal((await startTriage("1")).status, 201, "an ended session no longer blocks the ticket");
});

test("the session tab runs a terminal over the socket and titles itself", async () => {
  const response = await fetch(`${daemon.url}/api/projects/sigma/tickets/2/actions/triage`, { method: "POST" });
  // Ticket 2 already has a session from the first test.
  assert.equal(response.status, 409);
  const sessions = (await (await fetch(`${daemon.url}/api/sessions`)).json()) as { id: string; ticket: string; status: string }[];
  const session = sessions.find((candidate) => candidate.ticket === "2" && candidate.status === "running")!;
  const pty = adapter.ptys.find((candidate) => candidate.spawn.env.WORKBAY_TICKET === "2")!;

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`${daemon.url}/sessions/${session.id}`);
    assert.equal(await page.title(), "sigma · #2 · triage · running");
    await page.locator(".xterm").waitFor();
    await page.waitForFunction(() => document.querySelector(".xterm-rows")?.textContent?.includes("welcome"));
    await page.locator(".xterm").click();
    await page.keyboard.type("hi");
    await page.waitForFunction(() => document.querySelector(".xterm-rows")?.textContent?.includes("echo:i"));
    assert.equal(pty.written.join(""), "hi");
    pty.exit(1);
    await page.waitForFunction(() => document.title === "sigma · #2 · triage · failed");
  } finally {
    await browser.close();
  }
});

test("a malformed tab message or socket path leaves the daemon running", async () => {
  const sessions = (await (await fetch(`${daemon.url}/api/sessions`)).json()) as { id: string; ticket: string; status: string }[];
  const session = sessions.find((candidate) => candidate.status === "running")!;
  const pty = adapter.ptys.find((candidate) => candidate.spawn.env.WORKBAY_TICKET === session.ticket && candidate.written.length === 0)!;

  const bad = new WebSocket(`${daemon.url.replace("http", "ws")}/api/sessions/%E0/pty`);
  await new Promise((resolve) => bad.on("error", resolve));

  const tab = terminal(session.id);
  await tab.opened;
  tab.socket.send("not json");
  tab.socket.send("null");
  tab.socket.send(JSON.stringify({ type: "input", data: "ok" }));
  await tab.seen("echo:ok");
  assert.deepEqual(pty.written, ["ok"]);
  tab.socket.close();
});

const hookUrl = () => `${daemon.url}/api/hooks`;

function hook(sessionId: string, event: string, fields: Record<string, string> = {}) {
  return fetch(hookUrl(), { method: "POST", body: JSON.stringify({ session_id: sessionId, hook_event_name: event, ...fields }) });
}

async function nowList(): Promise<SessionView[]> {
  return (await (await fetch(`${daemon.url}/api/now`)).json()) as SessionView[];
}

test("the project's own hooks stay in the launch settings beside Workbay's", async () => {
  const cwd = await makeProject("hooks", []);
  await mkdir(join(cwd, ".claude"));
  const own = { type: "command", command: "./lint.sh" };
  await writeFile(join(cwd, ".claude", "settings.json"), JSON.stringify({ model: "opus", hooks: { Stop: [{ hooks: [own] }] } }));
  await writeFile(join(cwd, ".claude", "settings.local.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [own] }] } }));

  const settings = launchSettings(await projectSettings(cwd), "http://daemon/api/hooks");
  const workbay = { hooks: [{ type: "http", url: "http://daemon/api/hooks" }] };
  assert.equal(settings.model, "opus");
  assert.deepEqual(settings.hooks?.Stop, [workbay, { hooks: [own] }]);
  assert.deepEqual(settings.hooks?.PreToolUse, [workbay, { matcher: "Bash", hooks: [own] }]);
  for (const event of ["UserPromptSubmit", "StopFailure", "SessionStart", "SessionEnd"]) assert.deepEqual(settings.hooks?.[event], [workbay]);
});

test("the PreToolUse hook denies a write outside the session's cwd and lets one inside run", async () => {
  const session = (await (await startTriage("3")).json()) as SessionView;
  const pty = adapter.ptys.at(-1)!;
  const cwd = pty.spawn.cwd;
  const outside = (await (await hook(session.id, "PreToolUse", { cwd, tool_name: "Write", tool_input: { file_path: "/etc/hosts", content: "" } })).json()) as {
    hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
  };
  assert.equal(outside.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(outside.hookSpecificOutput?.permissionDecisionReason ?? "", /\/etc\/hosts is outside the worktree/);
  const inside = await (await hook(session.id, "PreToolUse", { cwd, tool_name: "Write", tool_input: { file_path: join(cwd, "a.txt"), content: "" } })).json();
  assert.deepEqual(inside, {});
  pty.exit(0);
});

test("Stop puts the session first in Now as waiting; UserPromptSubmit clears it; StopFailure errors it but keeps it running", async () => {
  const session = (await (await startTriage("3")).json()) as SessionView;
  const pty = adapter.ptys.at(-1)!;
  assert.equal(pty.spawn.sessionId, session.id);
  assert.deepEqual(pty.spawn.settings.hooks?.Stop, [{ hooks: [{ type: "http", url: hookUrl() }] }]);

  assert.equal((await hook(session.id, "SessionStart")).status, 200);
  assert.equal((await hook(session.id, "Stop", { last_assistant_message: "Which stage?" })).status, 200);
  let now = await nowList();
  assert.equal(now[0]?.id, session.id);
  assert.equal(now[0]?.waiting, true);
  assert.equal(now[0]?.lastMessage, "Which stage?");
  assert.ok(now.length > 1 && now.slice(1).every((view) => !view.waiting && view.status === "running"));

  await hook(session.id, "UserPromptSubmit");
  now = await nowList();
  assert.equal(now.find((view) => view.id === session.id)?.waiting, false);

  assert.equal((await hook("no-such-session", "Stop")).status, 404);
  assert.equal((await hook(session.id, "Bogus")).status, 400);

  await hook(session.id, "StopFailure", { error: "rate_limit" });
  const sessions = (await (await fetch(`${daemon.url}/api/sessions`)).json()) as SessionView[];
  const errored = sessions.find((view) => view.id === session.id);
  assert.equal(errored?.status, "running");
  assert.equal(errored?.error, "rate_limit");
  assert.equal(errored?.waiting, true);
  assert.ok((await nowList()).some((view) => view.id === session.id));

  const ptys = adapter.ptys.length;
  assert.equal((await startTriage("3")).status, 409);
  assert.equal((await fetch(`${daemon.url}/api/sessions/${session.id}/resume`, { method: "POST" })).status, 409);
  assert.equal(adapter.ptys.length, ptys);

  const tab = new WebSocket(`${daemon.url.replace("http", "ws")}/api/sessions/${session.id}/pty`);
  await new Promise((resolve) => tab.on("open", resolve));
  tab.send(JSON.stringify({ type: "input", data: "retry" }));
  for (let tries = 0; tries < 100 && !pty.written.includes("retry"); tries++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(pty.written.includes("retry"));
  tab.close();

  await hook(session.id, "UserPromptSubmit");
  const retried = ((await (await fetch(`${daemon.url}/api/sessions`)).json()) as SessionView[]).find((view) => view.id === session.id);
  assert.equal(retried?.error, undefined);
  assert.equal(retried?.status, "running");
  pty.exit(0);
});

test("without hooks, a quiet PTY counts as waiting until the operator types", async () => {
  const quietAdapter = new FakeAdapter();
  const quiet = await startDaemon({ home: await makeHome(), pollMs: 50, adapter: quietAdapter, quietMs: 30 });
  try {
    const project = await makeProject("quiet", [ticket("1", "Quiet")]);
    await writeFile(join(project, ".workbay", "workflow.ts"), workflowSource);
    await fetch(`${quiet.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: project }) });
    const session = (await (await fetch(`${quiet.url}/api/projects/quiet/tickets/1/actions/triage`, { method: "POST" })).json()) as SessionView;
    const view = async () => ((await (await fetch(`${quiet.url}/api/now`)).json()) as SessionView[])[0];
    for (let tries = 0; tries < 100 && (await view())?.waiting !== true; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await view())?.waiting, true);

    const tab = new WebSocket(`${quiet.url.replace("http", "ws")}/api/sessions/${session.id}/pty`);
    await new Promise((resolve) => tab.on("open", resolve));
    tab.send(JSON.stringify({ type: "input", data: "go" }));
    for (let tries = 0; tries < 100 && (await view())?.waiting !== false; tries++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await view())?.waiting, false);
    tab.close();
  } finally {
    await quiet.close();
  }
});

test("the Now strip lists active sessions, the waiting one first and lit; a click opens it", async () => {
  const session = (await (await startTriage("4")).json()) as SessionView;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(daemon.url);
    const chips = page.locator("#now .session");
    await chips.first().waitFor();
    await hook(session.id, "Stop", { last_assistant_message: "Ready?" });
    const first = page.locator("#now .session").first();
    await page.waitForFunction(() => document.querySelector("#now .session")?.classList.contains("waiting"));
    assert.equal(await first.getAttribute("data-ticket"), "4");
    assert.equal(await first.getAttribute("href"), session.url);
    assert.equal(await page.locator("#now .session.waiting").count(), 1);

    const [tab] = await Promise.all([page.context().waitForEvent("page"), first.click()]);
    await tab.waitForLoadState();
    assert.equal(await tab.title(), "sigma · #4 · triage · running");

    await hook(session.id, "UserPromptSubmit");
    await page.waitForFunction(() => document.querySelectorAll("#now .session.waiting").length === 0);
  } finally {
    await browser.close();
  }
});

test("a malformed .claude/settings.json answers 422 naming the file and starts no session", async () => {
  const file = join(repo, ".claude", "settings.json");
  await mkdir(join(repo, ".claude"), { recursive: true });
  await writeFile(file, "{ not json");
  const spawned = adapter.ptys.length;
  try {
    const response = await startTriage("5");
    assert.equal(response.status, 422);
    const { error } = (await response.json()) as { error: string };
    assert.ok(error.includes(file), error);
  } finally {
    await rm(join(repo, ".claude"), { recursive: true });
  }
  assert.equal(adapter.ptys.length, spawned);
  const db = new DatabaseSync(join(repo, ".workbay", "state", "workbay.db"));
  assert.equal(db.prepare("SELECT count(*) AS n FROM runs WHERE ticket = '5'").get()?.n, 0);
  db.close();
});
