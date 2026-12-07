// The test stand on the main seam: a daemon in the test process, driven
// through its API, with a fake tracker (a JSON file read by `memory`).
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import { startDaemon, type Daemon } from "../src/daemon.ts";
import { FakeAdapter } from "./fake-pty.ts";
import type { TicketInput } from "../src/sources/memory.ts";

const workflowSource = `import { readFileSync } from "node:fs";
import { defineWorkflow, memory } from "workbay";

export default defineWorkflow({
  source: memory(() => JSON.parse(readFileSync(new URL("./tickets.json", import.meta.url), "utf8"))),
  stateOf: (ticket) => ticket.labels.find((label) => label.startsWith("stage:"))?.slice("stage:".length) ?? "needs-triage",
});
`;

export interface Stand {
  home: string;
  daemon: Daemon;
  makeProject(name: string, tickets: TicketInput[]): Promise<string>;
  setTickets(projectPath: string, tickets: TicketInput[]): Promise<void>;
  addProject(path: string): Promise<Response>;
  projects(): Promise<unknown>;
}

export function ticket(id: string, title: string, labels: string[] = []): TicketInput {
  return { id, title, labels, state: "open" };
}

export async function makeHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "workbay-home-"));
}

export async function makeProject(name: string, tickets: TicketInput[]): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "workbay-project-")), name);
  await mkdir(join(path, ".workbay"), { recursive: true });
  await writeFile(join(path, ".workbay", "workflow.ts"), workflowSource);
  await setTickets(path, tickets);
  return path;
}

export async function setTickets(projectPath: string, tickets: TicketInput[]): Promise<void> {
  await writeFile(join(projectPath, ".workbay", "tickets.json"), JSON.stringify(tickets));
}

export async function startStand(pollMs = 50): Promise<Stand> {
  const home = await makeHome();
  // Sessions start on a fake PTY, never the real agent.
  const daemon = await startDaemon({ home, pollMs, adapter: new FakeAdapter() });
  return {
    home,
    daemon,
    makeProject,
    setTickets,
    addProject: (path) =>
      fetch(`${daemon.url}/api/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path }),
      }),
    projects: async () => (await fetch(`${daemon.url}/api/projects`)).json(),
  };
}

/** Polls until `check` holds. No budget of its own: the test runner's timeout is the only limit. */
export async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await check())) await sleep(20);
}

/** Starts a run of `ticket` and resolves with its id on that run's `run-end` event. */
export async function runTo(url: string, project: string, ticket: string): Promise<string> {
  const socket = new WebSocket(`${url.replace("http", "ws")}/api/events`);
  try {
    const ended = new Set<string>();
    let wake = () => {};
    socket.on("message", (data) => {
      const message = JSON.parse(String(data));
      if (message.type !== "run-event" || message.event.type !== "run-end") return;
      ended.add(message.event.run);
      wake();
    });
    await new Promise((resolve) => socket.on("open", resolve));
    const response = await fetch(`${url}/api/projects/${project}/runs`, { method: "POST", body: JSON.stringify({ ticket }) });
    if (response.status !== 202) throw new Error(`the run of #${ticket} did not start: ${response.status} ${await response.text()}`);
    const { id } = (await response.json()) as { id: string };
    while (!ended.has(id)) await new Promise<void>((resolve) => (wake = resolve));
    return id;
  } finally {
    socket.close();
  }
}
