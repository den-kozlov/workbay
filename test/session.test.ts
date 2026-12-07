import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { WebSocket } from "ws";
import { startDaemon, type Daemon, type TicketView } from "../src/daemon.ts";
import type { AgentAdapter, Pty, PtySpawn } from "../src/sessions.ts";
import { makeHome, makeProject, ticket } from "./stand.ts";

/** A PTY that echoes its input back as `echo:<input>` and exits when told to. */
class FakePty implements Pty {
  written: string[] = [];
  private readonly listeners: ((data: string) => void)[] = [];
  private readonly exits: ((code: number) => void)[] = [];

  constructor(readonly spawn: PtySpawn) {}

  write(data: string): void {
    this.written.push(data);
    this.emit(`echo:${data}`);
  }
  resize(): void {}
  onData(listener: (data: string) => void): void {
    this.listeners.push(listener);
  }
  onExit(listener: (code: number) => void): void {
    this.exits.push(listener);
  }
  emit(data: string): void {
    for (const listener of this.listeners) listener(data);
  }
  exit(code: number): void {
    for (const listener of this.exits) listener(code);
  }
  kill(): void {
    this.exit(129);
  }
}

class FakeAdapter implements AgentAdapter {
  ptys: FakePty[] = [];
  spawn(spawn: PtySpawn): Pty {
    const pty = new FakePty(spawn);
    this.ptys.push(pty);
    queueMicrotask(() => pty.emit("welcome\r\n"));
    return pty;
  }
}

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
  repo = await makeProject("sigma", [ticket("1", "Triage me"), ticket("2", "Other")]);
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
