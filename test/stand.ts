// The test stand on the main seam: a daemon in the test process, driven
// through its API, with a fake tracker (a JSON file read by `memory`).
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
