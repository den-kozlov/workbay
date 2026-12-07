import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { page } from "./page.ts";
import { ProjectWorker } from "./project-worker.ts";
import type { TicketSummary } from "./source.ts";
import { addProject, listProjects, type Project } from "./registry.ts";

export interface TicketView {
  id: string;
  title: string;
  stage: string;
}

export interface ProjectView extends Project {
  tickets: TicketView[];
  error?: string;
}

export interface DaemonInfo {
  pid: number;
  url: string;
}

export interface Daemon {
  url: string;
  close(): Promise<void>;
}

export class DaemonAlreadyRunning extends Error {
  constructor(readonly info: DaemonInfo) {
    super(`Workbay daemon is already running (pid ${info.pid}) at ${info.url}`);
  }
}

function infoFile(home: string): string {
  return join(home, "daemon.json");
}

/** The running daemon, or undefined when none is: a lock left by a dead process does not count. */
export async function runningDaemon(home: string): Promise<DaemonInfo | undefined> {
  let info: DaemonInfo;
  try {
    info = JSON.parse(await readFile(infoFile(home), "utf8")) as DaemonInfo;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    process.kill(info.pid, 0);
    return info;
  } catch {
    return undefined;
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

interface ProjectState {
  project: Project;
  worker: ProjectWorker;
  view: ProjectView;
  /** The last viewed ticket by id, with its stage: viewed again only when its `changeKey` changes. */
  cache: Map<string, { changeKey: string; view: TicketView }>;
  /** The poll in flight: a poll that comes while one runs waits for it instead of reading the tracker again. */
  polling?: Promise<void>;
}

export async function startDaemon(options: { home: string; port?: number; pollMs?: number }): Promise<Daemon> {
  const { home, port = 0, pollMs = 5000 } = options;
  const running = await runningDaemon(home);
  if (running !== undefined) throw new DaemonAlreadyRunning(running);

  const projects = new Map<string, ProjectState>();
  const server = createServer((request, response) => {
    route(request, response).catch((error: unknown) => sendJson(response, 500, { error: String(error) }));
  });
  const sockets = new WebSocketServer({ server, path: "/api/events" });

  function broadcast(event: object): void {
    const message = JSON.stringify(event);
    for (const client of sockets.clients) client.send(message);
  }

  async function ticketView(state: ProjectState, summary: TicketSummary): Promise<TicketView> {
    const cached = state.cache.get(summary.id);
    if (cached?.changeKey === summary.changeKey) return cached.view;
    const ticket = await state.worker.viewTicket(summary.id);
    return { id: ticket.id, title: ticket.title, stage: await state.worker.stateOf(ticket) };
  }

  function refresh(state: ProjectState): Promise<void> {
    state.polling ??= poll(state).finally(() => (state.polling = undefined));
    return state.polling;
  }

  async function poll(state: ProjectState): Promise<void> {
    let next: ProjectView;
    try {
      const open = (await state.worker.listTickets()).filter((summary) => summary.state === "open");
      const views = await Promise.all(open.map((summary) => ticketView(state, summary)));
      state.cache = new Map(open.map((summary, at) => [summary.id, { changeKey: summary.changeKey, view: views[at]! }]));
      next = { ...state.project, tickets: views };
    } catch (error) {
      next = { ...state.project, tickets: state.view.tickets, error: (error as Error).message };
    }
    if (JSON.stringify(next) !== JSON.stringify(state.view)) {
      state.view = next;
      broadcast({ type: "tickets-changed", project: state.project.name });
    }
  }

  async function open(project: Project): Promise<void> {
    if (projects.has(project.path)) return;
    const state = { project, worker: new ProjectWorker(project.path), view: { ...project, tickets: [] }, cache: new Map() };
    projects.set(project.path, state);
    await refresh(state);
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const json = (status: number, body: unknown) => sendJson(response, status, body);
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(page);
    } else if (request.method === "GET" && request.url === "/api/projects") {
      json(200, [...projects.values()].map((state) => state.view));
    } else if (request.method === "POST" && request.url === "/api/projects") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const { path } = JSON.parse(body) as { path?: unknown };
      if (typeof path !== "string") return json(400, { error: "body must be {\"path\": string}" });
      const project = await addProject(home, path);
      await open(project);
      json(201, projects.get(project.path)?.view);
    } else {
      json(404, { error: "not found" });
    }
  }

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await mkdir(home, { recursive: true });
  await writeFile(infoFile(home), JSON.stringify({ pid: process.pid, url } satisfies DaemonInfo));

  await Promise.all((await listProjects(home)).map(open));
  const timer = setInterval(() => {
    for (const state of projects.values()) void refresh(state);
  }, pollMs);

  return {
    url,
    async close() {
      clearInterval(timer);
      for (const state of projects.values()) state.worker.stop();
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      await new Promise((resolve) => server.close(resolve));
      await rm(infoFile(home), { force: true });
    },
  };
}
