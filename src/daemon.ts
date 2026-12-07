import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { page } from "./page.ts";
import { ProjectWorker } from "./project-worker.ts";
import type { TicketSummary } from "./source.ts";
import type { StageView } from "./workflow.ts";
import { addProject, listProjects, type Project } from "./registry.ts";

/** What the tree shows of one ticket: the stage from `stateOf` and the tracker's relations. */
export interface TicketView {
  id: string;
  title: string;
  stage: string;
  state: "open" | "closed";
  labels: string[];
  assignees: string[];
  parent?: string;
  children: string[];
  blockedBy: string[];
  blocking: string[];
  /** The ticket this one was split off from, read from a "Follow-up of #N" line in its body. */
  followUpOf?: string;
  updatedAt: string;
  /** The daemon's sub-state (session, run, waiting, failed, question); the daemon runs no sessions yet. */
  substate?: string;
}

export interface ProjectView extends Project {
  tickets: TicketView[];
  /** The stages workflow.ts describes, with their action buttons. */
  stages: Record<string, StageView>;
  error?: string;
  /** Set while a saved workflow.ts fails to load; the project runs on its last good version. */
  configError?: string;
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

const actionPath = /^\/api\/projects\/([^/]+)\/tickets\/([^/]+)\/actions\/([^/]+)$/;

function readWorkflow(projectPath: string): Promise<string | undefined> {
  return readFile(join(projectPath, ".workbay", "workflow.ts"), "utf8").catch(() => undefined);
}

interface ProjectState {
  project: Project;
  worker: ProjectWorker;
  view: ProjectView;
  /** The workflow.ts text the current worker was started from (or failed to load from). */
  source?: string;
  configError?: string;
  watcher?: FSWatcher;
  reloadTimer?: NodeJS.Timeout;
  reloads: number;
  /** The last viewed ticket by id, with its stage: viewed again only when its `changeKey` changes. */
  cache: Map<string, { changeKey: string; view: TicketView }>;
  /** The last stage seen of each ticket; it outlives reloads, so a reload fires no onEnter. */
  entered: Map<string, string>;
  /** Until the first poll ends, a ticket's stage is where it already was, not a stage it enters. */
  polled: boolean;
  stages: Record<string, StageView>;
  /** The poll in flight: a poll that comes while one runs waits for it instead of reading the tracker again. */
  polling?: Promise<void>;
}

export async function startDaemon(options: {
  home: string;
  port?: number;
  pollMs?: number;
  reloadDebounceMs?: number;
}): Promise<Daemon> {
  const { home, port = 0, pollMs = 5000, reloadDebounceMs = 100 } = options;
  const running = await runningDaemon(home);
  if (running !== undefined) throw new DaemonAlreadyRunning(running);

  const projects = new Map<string, ProjectState>();
  let closed = false;
  const server = createServer((request, response) => {
    route(request, response).catch((error: unknown) => sendJson(response, 500, { error: String(error) }));
  });
  const sockets = new WebSocketServer({ server, path: "/api/events" });

  function broadcast(event: object): void {
    const message = JSON.stringify(event);
    for (const client of sockets.clients) client.send(message);
  }

  async function ticketView(state: ProjectState, worker: ProjectWorker, summary: TicketSummary): Promise<TicketView> {
    const cached = state.cache.get(summary.id);
    if (cached?.changeKey === summary.changeKey) return cached.view;
    const ticket = await worker.viewTicket(summary.id);
    const { id, title, labels, assignees, parent, children, blockedBy, blocking, updatedAt } = ticket;
    const followUpOf = /follow-up of #(\S+?)[.,;:)]?(?:\s|$)/i.exec(ticket.body)?.[1];
    const stage = await worker.stateOf(ticket);
    const before = state.entered.get(id);
    state.entered.set(id, stage);
    if (state.polled && before !== stage) await worker.enter(ticket, stage);
    return {
      id,
      title,
      stage,
      state: ticket.state,
      labels,
      assignees,
      ...(parent === undefined ? {} : { parent }),
      children,
      blockedBy,
      blocking,
      ...(followUpOf === undefined ? {} : { followUpOf }),
      updatedAt,
    };
  }

  function refresh(state: ProjectState): Promise<void> {
    if (state.polling === undefined) {
      const polling = poll(state).finally(() => {
        if (state.polling === polling) state.polling = undefined;
      });
      state.polling = polling;
    }
    return state.polling;
  }

  async function poll(state: ProjectState): Promise<void> {
    const { worker } = state;
    let next: ProjectView;
    try {
      // Closed tickets too: the tree shows them on "Show closed" and needs them to tell a closed blocker from an open one.
      const summaries = await worker.listTickets();
      const views = await Promise.all(summaries.map((summary) => ticketView(state, worker, summary)));
      // A reload swapped the worker while this poll ran; the new worker's poll has the answer.
      if (state.worker !== worker) return;
      state.cache = new Map(summaries.map((summary, at) => [summary.id, { changeKey: summary.changeKey, view: views[at]! }]));
      state.polled = true;
      next = { ...state.project, tickets: views, stages: state.stages };
    } catch (error) {
      if (state.worker !== worker) return;
      next = { ...state.project, tickets: state.view.tickets, stages: state.stages, error: (error as Error).message };
    }
    if (state.configError !== undefined) next.configError = state.configError;
    if (JSON.stringify(next) !== JSON.stringify(state.view)) {
      state.view = next;
      broadcast({ type: "tickets-changed", project: state.project.name });
    }
  }

  async function open(project: Project): Promise<void> {
    if (projects.has(project.path)) return;
    const state: ProjectState = {
      project,
      source: await readWorkflow(project.path),
      worker: new ProjectWorker(project.path),
      view: { ...project, tickets: [], stages: {} },
      reloads: 0,
      cache: new Map(),
      entered: new Map(),
      polled: false,
      stages: {},
    };
    projects.set(project.path, state);
    watchWorkflow(state);
    // A worker that fails to load leaves no stages; the poll reports its error.
    state.stages = await state.worker.stages().catch(() => ({}));
    await refresh(state);
  }

  function watchWorkflow(state: ProjectState): void {
    try {
      // Only workflow.ts counts: the tracker's files and the adapters' logs live beside it in .workbay/.
      state.watcher = watch(join(state.project.path, ".workbay"), (_event, filename) => {
        if (filename !== "workflow.ts") return;
        clearTimeout(state.reloadTimer);
        state.reloadTimer = setTimeout(() => void reload(state), reloadDebounceMs);
      });
    } catch (error) {
      // No .workbay/ to watch: the worker's load error already tells the operator.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  /** Swaps in a worker on the saved workflow.ts; when it fails to load, the last good worker keeps running. */
  async function reload(state: ProjectState): Promise<void> {
    // A save that leaves the text unchanged, or a stale event from before the watch began, reloads nothing.
    const source = await readWorkflow(state.project.path);
    if (source === state.source) return;
    state.source = source;
    const attempt = ++state.reloads;
    const next = new ProjectWorker(state.project.path);
    let stages: Record<string, StageView>;
    try {
      stages = await next.stages();
    } catch (error) {
      next.stop();
      if (attempt !== state.reloads) return;
      state.configError = (error as Error).message;
      return refresh(state);
    }
    // A later save started its own reload while this one loaded: that one wins.
    if (attempt !== state.reloads || closed) return next.stop();
    const previous = state.worker;
    state.worker = next;
    state.stages = stages;
    state.configError = undefined;
    // The new workflow may stage the same tickets differently, so no cached view carries over.
    state.cache = new Map();
    previous.stop();
    // A poll still in flight reads the old worker; the refresh has to start on the new one.
    state.polling = undefined;
    await refresh(state);
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const json = (status: number, body: unknown) => sendJson(response, status, body);
    const actionCall = actionPath.exec(request.url ?? "");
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
    } else if (request.method === "POST" && actionCall !== null) {
      const [name, ticketId, actionId] = actionCall.slice(1).map(decodeURIComponent);
      const state = [...projects.values()].find((candidate) => candidate.project.name === name);
      if (state === undefined) return json(404, { error: `no project ${name}` });
      const stage = state.view.tickets.find((ticket) => ticket.id === ticketId)?.stage;
      if (stage === undefined) return json(404, { error: `no ticket ${ticketId} in ${name}` });
      const action = state.stages[stage]?.actions.find((candidate) => candidate.id === actionId);
      if (action === undefined) return json(404, { error: `no action ${actionId} in stage ${stage}` });
      if (action.to === undefined) return json(501, { error: "actions that start a session are not built yet" });
      await state.worker.transition(ticketId!, action.to);
      // A poll in flight read the tracker before the write; this one reads it after.
      await state.polling;
      await refresh(state);
      json(200, state.view);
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
      closed = true;
      clearInterval(timer);
      for (const state of projects.values()) {
        state.watcher?.close();
        clearTimeout(state.reloadTimer);
        state.worker.stop();
      }
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      await new Promise((resolve) => server.close(resolve));
      await rm(infoFile(home), { force: true });
    },
  };
}
