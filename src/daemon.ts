import { existsSync, watch, type FSWatcher } from "node:fs";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { WebSocketServer, type WebSocket } from "ws";
import { claudeAgentRunner, type AgentOutcome, type AgentRunner, type Signal } from "./agent-runner.ts";
import { isXtermAsset, page, sessionPage, xtermAsset } from "./page.ts";
import { ProjectWorker } from "./project-worker.ts";
import type { Comment, Ticket, TicketSummary } from "./source.ts";
import { roleFor, type Role, type RoleConfig, type RunConfig, type StageView } from "./workflow.ts";
import type { LifecycleEvent, LifecycleInfo } from "./plugin.ts";
import { addProject, listProjects, type Project } from "./registry.ts";
import { databaseOf, type AwaitingMerge, RunStore, type HistoryEntry, type RunEvent, type RunStatus, type RunView } from "./runs.ts";
import { branchOf, worktreeProvider, type Env, type SandboxProvider } from "./sandbox.ts";
import { defaultPriority, inboxOrder, type AnswerRoute, type InboxItem, type InboxSection, type Question } from "./inbox.ts";
import { claudeAgentAdapter, hookEvents, launchSettings, MalformedSettings, projectSettings, titleOf, type AgentAdapter, type ClaudeSettings, type HookEvent, type Pty, type PtySpawn, type SessionView } from "./sessions.ts";
import { serveMcp } from "./mcp.ts";
import { baseIdleMs, runExecutor, type ReadyTicket } from "./executor.ts";
import { claudeUsage, limitedRunner, limitStops, resetMarginMs, type LimitSource, type LimitWindows } from "./limits.ts";
import { preflight as runPreflight, takeLock } from "./preflight.ts";
import type { HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { autonomyBrief, defaultLargeChange, maxFixRuns, preToolUseDecision, riskFlags } from "./autonomy.ts";
import { hasPlan, noPlanFlag, planText, verificationPlanOf, type ReportItem, type VerificationPlan } from "./verification.ts";
import { OutOfScope, performTask, shortQuestion, type RunScope, type TaskOperation } from "./tasks.ts";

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
  /** The daemon's sub-state (session, run, waiting, failed, question); `▶ session` and `⚙ run` exist yet. */
  substate?: string;
  /** The risk flags of the ticket's last flagged run, until the operator dismisses them. */
  flags?: string[];
}

export interface ProjectView extends Project {
  tickets: TicketView[];
  /** The stages workflow.ts describes, with their action buttons. */
  stages: Record<string, StageView>;
  error?: string;
  /** Set while a saved workflow.ts fails to load; the project runs on its last good version. */
  configError?: string;
}

/** A ticket the context panel links to: the parent chain, the blockers, the blocked tickets. */
export interface TicketLink {
  id: string;
  title: string;
  stage?: string;
}

/** What a session's context panel shows: its ticket in full, the relations and the stage's actions. */
export interface SessionContext {
  session: SessionView;
  ticket: TicketView & { body: string; comments: Comment[] };
  /** From the root (a PRD or a wayfinder map) down to the direct parent. */
  parents: TicketLink[];
  blockedBy: TicketLink[];
  blocking: TicketLink[];
  actions: StageView["actions"];
  /** The ticket's sessions and runs, newest first. */
  history: HistoryEntry[];
  /** The ticket's plan, read from its body now, and the report of its latest run that gave one. */
  verification: VerificationPlan & { flags: string[]; report?: ReportItem[] };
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
  cache: Map<string, Viewed>;
  /** The last stage seen of each ticket; it outlives reloads, so a reload fires no onEnter. */
  entered: Map<string, string>;
  /** Until the first poll ends, a ticket's stage is where it already was, not a stage it enters. */
  polled: boolean;
  stages: Record<string, StageView>;
  /** The poll in flight: a poll that comes while one runs waits for it instead of reading the tracker again. */
  polling?: Promise<void>;
  /** Opened on the project's first run or session, or when it opens with sessions to restore. */
  store?: RunStore;
  /** The running executor; it ends after a stop. */
  executor?: Promise<void>;
  /** A start claimed before its preflight, so a second start at the same time is refused. */
  starting?: boolean;
  /** The stop the operator asked for, while the executor winds down. */
  stop?: StopMode;
  /** Cuts the executor's agents on a hard stop. */
  abort?: AbortController;
  /** What the last failed preflight found. */
  problems?: string[];
  /** The open question of each ticket, by ticket id, until the operator answers it; SQLite keeps the dialog. */
  questions: Map<string, Question & { since: string }>;
  /** The flags of each ticket's last flagged run, by ticket id, until the operator dismisses them. */
  flagged: Map<string, { flags: string[]; since: string }>;
  /** Tickets that took `maxFixRuns` fix runs: the executor leaves them to the operator. */
  looping: Map<string, { fixRuns: number; since: string }>;
  /** The implementer runs of a ticket when the operator dismissed its loop; fix runs count from there. */
  loopBase: Map<string, number>;
}

/** A ticket as the last poll viewed it: the tree's view, the ticket itself and its stage's `inbox` reason. */
interface Viewed {
  changeKey: string;
  view: TicketView;
  ticket: Ticket;
  rule?: string;
}

export type StopMode = "soft" | "hard";

/** The executor of a project as the page sees it. */
export interface ExecutorView {
  status: "stopped" | "running" | "stopping";
  stop?: StopMode;
  problems?: string[];
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let body = "";
  for await (const chunk of request) body += chunk;
  const parsed: unknown = body === "" ? {} : JSON.parse(body);
  if (typeof parsed !== "object" || parsed === null) throw new HttpError(400, "body must be a JSON object");
  return parsed as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== "string") throw new HttpError(400, `body.${name} must be a string`);
  return value;
}

function optionalString(body: Record<string, unknown>, name: string): string | undefined {
  return body[name] === undefined ? undefined : stringField(body, name);
}

function stringList(body: Record<string, unknown>, name: string): string[] {
  const value = body[name] ?? [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new HttpError(400, `body.${name} must be a list of strings`);
  return value;
}

/** A session: its PTY while it runs, every byte it wrote (so a reopened tab shows the same screen) and its open tabs. */
interface Session {
  view: SessionView;
  /** None for a session restored from SQLite until it is resumed. */
  pty?: Pty;
  cwd: string;
  log: string;
  output: string;
  tabs: Set<WebSocket>;
  store: RunStore;
  /** A hook came in: the PTY heuristic for waiting stands down. */
  hooked: boolean;
  /** Fires when the PTY falls quiet, the fallback for a session whose hooks never come. */
  quiet?: NodeJS.Timeout;
}

function isHookEvent(name: unknown): name is HookEvent {
  return hookEvents.some((event) => event === name);
}

/** Running sessions, the ones waiting for the operator first. */
function nowOrder(sessions: SessionView[]): SessionView[] {
  return sessions.filter((view) => view.status === "running").sort((a, b) => Number(b.waiting) - Number(a.waiting));
}

const sessionSocketPath = /^\/api\/sessions\/([^/]+)\/pty$/;

type TabMessage = { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };

/** A message from a session's tab, or undefined when it is not a JSON object. */
function tabMessage(text: string): TabMessage | undefined {
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return undefined;
  }
  return typeof message === "object" && message !== null ? (message as TabMessage) : undefined;
}

const execFileAsync = promisify(execFile);

/** The merger's failures in a row on a branch before the inbox shows it and the merger stops trying. */
const maxFailedMerges = 2;

/** How an implementer run ended: the signal and the question of NEEDS-HUMAN. */
type Ending = Pick<AgentOutcome, "signal" | "question">;

/** The step's template with `{{GATES}}` and the given placeholders filled in. */
function fill(template: string, config: RunConfig, values: Record<string, string>): string {
  let text = template.replaceAll("{{GATES}}", (config.gates ?? []).join(" && "));
  for (const [name, value] of Object.entries(values)) text = text.replaceAll(`{{${name}}}`, value);
  return text;
}

/** `<architecture>sound|blocked</architecture>` with its `<architecture-note>`; no verdict counts as blocked. */
export function verdictOf(output: string): { sound: boolean; note: string } {
  const verdict = /<architecture>\s*(sound|blocked)\s*<\/architecture>/.exec(output)?.[1];
  const note = /<architecture-note>([\s\S]*?)<\/architecture-note>/.exec(output)?.[1]?.trim();
  if (verdict === undefined) return { sound: false, note: note ?? "the reviewer gave no verdict" };
  return { sound: verdict === "sound", note: note ?? "" };
}

/** Commits what a run left in its worktree, so the branch keeps it; nothing to commit is no error. */
async function commitWip(path: string, message: string): Promise<void> {
  const { stdout } = await execFileAsync("git", ["status", "--porcelain"], { cwd: path });
  if (stdout.trim() === "") return;
  await execFileAsync("git", ["add", "-A"], { cwd: path });
  await execFileAsync("git", ["commit", "-q", "--no-verify", "-m", message], { cwd: path });
}

function statusOf(signal: Signal | undefined): RunStatus {
  if (signal === "COMPLETE") return "complete";
  if (signal === "NEEDS-HUMAN") return "needs-human";
  return "incomplete";
}

export async function startDaemon(options: {
  home: string;
  port?: number;
  pollMs?: number;
  reloadDebounceMs?: number;
  /** The executor's first wait without work; it doubles up to 60 times this. */
  idleMs?: number;
  runner?: AgentRunner;
  sandbox?: SandboxProvider;
  adapter?: AgentAdapter;
  /** The Claude plan windows; by default the usage API of CLAUDE_CODE_OAUTH_TOKEN. */
  limits?: LimitSource;
  /** The slack after a window's reset before a waiting agent starts. */
  limitMarginMs?: number;
  /** How long a session's PTY stays quiet before it counts as waiting, when no hook ever came. */
  quietMs?: number;
  /** The checks before the executor starts: the problems found; by default `preflight` on the daemon's environment. */
  preflight?: (repo: string, config: RunConfig) => Promise<string[]>;
  /** Watches a project's .workbay/ for saves of workflow.ts; `fs.watch` by default. */
  watch?: typeof watch;
}): Promise<Daemon> {
  const {
    home,
    port = 0,
    pollMs = 5000,
    reloadDebounceMs = 100,
    idleMs = baseIdleMs,
    runner = claudeAgentRunner,
    adapter = claudeAgentAdapter,
    quietMs = 10_000,
    limits = claudeUsage(),
    limitMarginMs = resetMarginMs,
    preflight = runPreflight,
    watch: watchDir = watch,
  } = options;
  const sandbox = options.sandbox ?? worktreeProvider(join(home, "worktrees"));
  const running = await runningDaemon(home);
  if (running !== undefined) throw new DaemonAlreadyRunning(running);

  const projects = new Map<string, ProjectState>();
  /** The active runs by id; a ticket has at most one (D20). */
  const runs = new Map<string, RunView>();
  const runsDone = new Set<Promise<unknown>>();
  /** Sessions by id, ended ones too: their tab still shows the last screen. A ticket has one running (D20). */
  const sessions = new Map<string, Session>();
  /** What each active run may write to in the tracker, by run id. */
  const scopes = new Map<string, RunScope>();
  /** Ends the executors' waits on close and on a stop. */
  const wakers = new Set<() => void>();
  let closed = false;
  /** The last reading of the plan windows, for the header. */
  let limitWindows: LimitWindows | undefined;
  const agents = limitedRunner(runner, {
    source: limits,
    marginMs: limitMarginMs,
    read: (windows) => (limitWindows = windows),
    wait(ms, reason) {
      broadcast({ type: "limits", event: "wait", waitMs: ms, reason });
      return sleep(ms);
    },
    stopped: () => closed,
  });
  const server = createServer((request, response) => {
    route(request, response).catch((error: unknown) => sendJson(response, 500, { error: String(error) }));
  });
  // Node closes an idle keep-alive socket after 5 s. When the event loop stalls past that under load, the server closes
  // the socket a client (fetch, the page) is already writing its next request on, and the request fails with ECONNRESET.
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 61_000;
  const sockets = new WebSocketServer({ noServer: true });
  const terminals = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    if (request.url === "/api/events") return sockets.handleUpgrade(request, socket, head, (client) => sockets.emit("connection", client));
    // Session ids are UUIDs, so the path needs no decoding, which would throw on a malformed escape.
    const session = sessions.get(sessionSocketPath.exec(request.url ?? "")?.[1] ?? "");
    if (session === undefined) return socket.destroy();
    terminals.handleUpgrade(request, socket, head, (tab) => attachTab(session, tab));
  });

  function broadcast(event: object): void {
    const message = JSON.stringify(event);
    for (const client of sockets.clients) client.send(message);
  }

  async function ticketView(state: ProjectState, worker: ProjectWorker, summary: TicketSummary): Promise<Viewed> {
    const cached = state.cache.get(summary.id);
    if (cached?.changeKey === summary.changeKey) return cached;
    const ticket = await worker.viewTicket(summary.id);
    const { id, title, labels, assignees, parent, children, blockedBy, blocking, updatedAt } = ticket;
    const followUpOf = /follow-up of #(\S+?)[.,;:)]?(?:\s|$)/i.exec(ticket.body)?.[1];
    const stage = await worker.stateOf(ticket);
    const before = state.entered.get(id);
    state.entered.set(id, stage);
    if (state.polled && before !== stage) await worker.enter(ticket, stage);
    const rule = await worker.inbox(ticket, stage).catch((error: unknown) => {
      process.stderr.write(`workbay: ${state.project.name}: inbox of ticket ${id}: ${(error as Error).message}\n`);
      return undefined;
    });
    const view: TicketView = {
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
    return { changeKey: summary.changeKey, view, ticket, ...(rule === undefined ? {} : { rule }) };
  }

  /** Calls the `on[key]` handler of the ticket's stage; a handler's error goes to stderr and changes nothing else. */
  function fireOn(state: ProjectState, ticketId: string, key: string, event: unknown): void {
    const viewed = state.cache.get(ticketId);
    if (viewed === undefined) return;
    state.worker.on(viewed.ticket, viewed.view.stage, key, event).catch((error: unknown) => {
      process.stderr.write(`workbay: ${state.project.name}: on.${key} of ticket ${ticketId}: ${(error as Error).message}\n`);
    });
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
    let changed = false;
    try {
      // Closed tickets too: the tree shows them on "Show closed" and needs them to tell a closed blocker from an open one.
      const summaries = await worker.listTickets();
      const viewed = await Promise.all(summaries.map((summary) => ticketView(state, worker, summary)));
      // A reload swapped the worker while this poll ran; the new worker's poll has the answer.
      if (state.worker !== worker) return;
      // A new comment changes the changeKey but not the tree, and the session panels show it.
      changed = summaries.some((summary) => state.cache.get(summary.id)?.changeKey !== summary.changeKey);
      state.cache = new Map(viewed.map((entry) => [entry.view.id, entry]));
      state.polled = true;
      next = { ...state.project, tickets: viewed.map(({ view }) => withSubstate(state, view)), stages: state.stages };
    } catch (error) {
      if (state.worker !== worker) return;
      next = { ...state.project, tickets: state.view.tickets, stages: state.stages, error: (error as Error).message };
    }
    if (state.configError !== undefined) next.configError = state.configError;
    if (changed || JSON.stringify(next) !== JSON.stringify(state.view)) {
      state.view = next;
      broadcast({ type: "tickets-changed", project: state.project.name });
    }
  }

  function hasActiveRun(project: string, ticket: string): boolean {
    return [...runs.values()].some((run) => run.project === project && run.ticket === ticket);
  }

  function activeSession(project: string, ticket: string): Session | undefined {
    return [...sessions.values()].find(({ view }) => view.project === project && view.ticket === ticket && view.status === "running");
  }

  /** One active HITL session per ticket. */
  function refuseSecondSession(project: string, ticket: string): void {
    const running = activeSession(project, ticket);
    if (running !== undefined) throw new HttpError(409, `ticket ${ticket} already has an active session: ${running.view.url}`);
  }

  function withSubstate(state: ProjectState, view: TicketView): TicketView {
    const flags = state.flagged.get(view.id)?.flags;
    if (flags !== undefined) view = { ...view, flags };
    if (hasActiveRun(state.project.name, view.id)) return { ...view, substate: "⚙ run" };
    if (activeSession(state.project.name, view.id) !== undefined) return { ...view, substate: "▶ session" };
    return view;
  }

  async function sessionContext(session: Session): Promise<SessionContext> {
    const state = projectNamed(session.view.project);
    const byId = new Map(state.view.tickets.map((view) => [view.id, view]));
    const view = byId.get(session.view.ticket);
    if (view === undefined) throw new HttpError(404, `no ticket ${session.view.ticket} in ${session.view.project}`);
    const { body, comments } = await state.worker.viewTicket(view.id);
    const linkOf = (id: string): TicketLink => {
      const linked = byId.get(id);
      return linked === undefined ? { id, title: "" } : { id, title: linked.title, stage: linked.stage };
    };
    const parents: TicketLink[] = [];
    // Up to the root, which is a PRD or a wayfinder map; a cycle in the tracker stops the walk.
    let parent = view.parent;
    while (parent !== undefined && !parents.some((link) => link.id === parent)) {
      parents.unshift(linkOf(parent));
      parent = byId.get(parent)?.parent;
    }
    return {
      session: session.view,
      ticket: { ...view, body, comments },
      parents,
      blockedBy: view.blockedBy.map(linkOf),
      blocking: view.blocking.map(linkOf),
      actions: state.stages[view.stage]?.actions ?? [],
      history: storeOf(state).history(view.id),
      verification: verificationOf(verificationPlanOf(body), storeOf(state).verificationReport(view.id)),
    };
  }

  function verificationOf(plan: VerificationPlan, report: ReportItem[] | undefined): SessionContext["verification"] {
    return { ...plan, flags: hasPlan(plan) ? [] : [noPlanFlag], ...(report === undefined ? {} : { report }) };
  }

  function projectNamed(name: string): ProjectState {
    const state = [...projects.values()].find((candidate) => candidate.project.name === name);
    if (state === undefined) throw new HttpError(404, `no project named ${name}`);
    return state;
  }

  /** The UI header: the plan windows with their stops, and each project's plugin elements. */
  async function header() {
    const plugins = await Promise.all(
      [...projects.values()].map(async (state) => {
        const elements = await state.worker.header().catch(() => []);
        return elements.map((entry) => ({ project: state.project.name, ...entry }));
      }),
    );
    return { limits: limitWindows === undefined ? null : { ...limitWindows, stops: limitStops }, plugins: plugins.flat() };
  }

  /** An implementer run on the ticket; the executor's `signal` cuts it on a hard stop. */
  function startRun(state: ProjectState, ticket: string, signal?: AbortSignal): { view: RunView; done: Promise<Ending> } {
    if (hasActiveRun(state.project.name, ticket)) throw new HttpError(409, `ticket ${ticket} already has a run`);
    const view: RunView = {
      id: randomUUID(),
      project: state.project.name,
      ticket,
      role: "implementer",
      status: "running",
      startedAt: new Date().toISOString(),
    };
    const store = storeOf(state);
    store.start(view);
    // A new run is the answer to the ticket's last failure: the store leaves those failures out of the inbox.
    broadcast({ type: "inbox-changed" });
    const publish = (event: RunEvent) => {
      store.record(event);
      if (event.type === "phase") view.phase = event.phase;
      if (event.type === "flag") view.flags = [...(view.flags ?? []), event.flag];
      if (event.type === "agent-start") {
        view.model = event.model;
        if (event.note !== undefined) view.note = event.note;
      }
      broadcast({ type: "run-event", project: state.project.name, event });
      fireOn(state, ticket, event.type, event);
    };
    runs.set(view.id, view);
    scopes.set(view.id, { run: view.id, ticket, created: new Set() });
    const done = executeRun(state, store, view, publish, signal).finally(() => {
      runs.delete(view.id);
      scopes.delete(view.id);
      runsDone.delete(done);
      void refresh(state);
    });
    runsDone.add(done);
    void refresh(state);
    return { view, done };
  }

  async function startSession(state: ProjectState, ticket: string, action: StageView["actions"][number]): Promise<SessionView> {
    const project = state.project.name;
    refuseSecondSession(project, ticket);
    const cwd = await sessionCwd(state, ticket, action.cwd);
    const settings = await sessionSettings(cwd);
    const id = randomUUID();
    const view: SessionView = {
      id,
      project,
      ticket,
      action: action.id,
      status: "running",
      waiting: false,
      startedAt: new Date().toISOString(),
      url: `/sessions/${id}`,
      title: "",
    };
    view.title = titleOf(view);
    const logDir = join(state.project.path, ".workbay", "state", "sessions");
    await mkdir(logDir, { recursive: true });
    const log = join(logDir, `${id}.log`);
    const store = storeOf(state);
    store.startSession({ ...view, log, cwd });
    const session: Session = { view, cwd, log, output: "", tabs: new Set(), store, hooked: false };
    sessions.set(id, session);
    launch(state, session, {
      settings,
      ...(action.model === undefined ? {} : { model: action.model }),
      ...withPrompt(action.prompt ?? action.command, ticket),
    });
    return view;
  }

  /** A closed session runs again: `claude --resume` in its cwd, under the same id, so its hooks still find it. */
  async function resumeSession(session: Session): Promise<SessionView> {
    const { view } = session;
    if (view.status === "running") throw new HttpError(409, `session ${view.id} is still running`);
    refuseSecondSession(view.project, view.ticket);
    const state = projectNamed(view.project);
    const settings = await sessionSettings(session.cwd);
    view.status = "running";
    view.waiting = false;
    view.title = titleOf(view);
    session.hooked = false;
    dropFailure(session);
    launch(state, session, { settings, resume: true });
    sendStatus(session);
    return view;
  }

  function launch(state: ProjectState, session: Session, spawn: Pick<PtySpawn, "settings" | "resume" | "prompt" | "model">): void {
    const { view, store, log } = session;
    const pty = adapter.spawn({
      ...spawn,
      cwd: session.cwd,
      sessionId: view.id,
      env: { WORKBAY_HOME: home, WORKBAY_PROJECT: view.project, WORKBAY_TICKET: view.ticket },
    });
    session.pty = pty;
    // Writes are chained so the log keeps the PTY's order.
    let logged = Promise.resolve();
    pty.onData((data) => {
      session.output += data;
      if (!session.hooked) {
        clearTimeout(session.quiet);
        session.quiet = setTimeout(() => setWaiting(session, true), quietMs);
      }
      logged = logged.then(() => appendFile(log, data));
      for (const tab of session.tabs) tab.send(JSON.stringify({ type: "data", data }));
    });
    pty.onExit((code) => {
      clearTimeout(session.quiet);
      session.pty = undefined;
      view.waiting = false;
      if (view.status === "running") view.status = code === 0 ? "exited" : "failed";
      view.title = titleOf(view);
      // On close the daemon records the end itself, before its stores close.
      if (!closed) store.update(view.id, { status: view.status, ended_at: new Date().toISOString() });
      sendStatus(session);
      void refresh(state);
    });
    void refresh(state);
  }

  function storeOf(state: ProjectState): RunStore {
    return (state.store ??= new RunStore(state.project.path));
  }

  /** The project's store when it has a database; reading does not create one. */
  function existingStore(state: ProjectState): RunStore | undefined {
    return state.store ?? (existsSync(databaseOf(state.project.path)) ? storeOf(state) : undefined);
  }

  /** The sessions, open questions, flags and loops of the project's SQLite; the sessions the last daemon left running died with it. */
  async function restoreSessions(state: ProjectState): Promise<void> {
    if (!existsSync(databaseOf(state.project.path))) return;
    const store = storeOf(state);
    store.closeOrphans(new Date().toISOString());
    for (const { ticket, ...question } of store.openQuestions()) state.questions.set(ticket, question);
    for (const { ticket, ...flag } of store.flagged()) state.flagged.set(ticket, flag);
    for (const { ticket, ...loop } of store.looping()) state.looping.set(ticket, loop);
    for (const { ticket, runs } of store.loopBases()) state.loopBase.set(ticket, runs);
    for (const row of store.sessions()) {
      if (sessions.has(row.id)) continue;
      const view: SessionView = {
        id: row.id,
        project: row.project,
        ticket: row.ticket,
        action: row.action,
        status: row.status,
        waiting: false,
        startedAt: row.startedAt,
        url: `/sessions/${row.id}`,
        title: "",
        ...(row.error === null ? {} : { error: row.error }),
      };
      view.title = titleOf(view);
      const output = await readFile(row.log, "utf8").catch(() => "");
      sessions.set(row.id, { view, cwd: row.cwd ?? state.project.path, log: row.log, output, tabs: new Set(), store, hooked: false });
    }
  }

  async function sessionSettings(cwd: string): Promise<ClaudeSettings> {
    try {
      return launchSettings(await projectSettings(cwd), `${url}/api/hooks`);
    } catch (error) {
      if (error instanceof MalformedSettings) throw new HttpError(422, error.message);
      throw error;
    }
  }

  /** The repo, a directory under it, or with `cwd: "worktree"` the ticket's worktree. */
  async function sessionCwd(state: ProjectState, ticket: string, cwd: string | undefined): Promise<string> {
    if (cwd === undefined) return state.project.path;
    if (cwd !== "worktree") return join(state.project.path, cwd);
    const { prepare = [] } = await state.worker.runConfig();
    return (await sandbox.create({ project: state.project.name, repo: state.project.path, id: ticket, prepare })).path;
  }

  /** Open tickets in the executor's ready stage that no open ticket blocks, no run holds, no open question holds and with no branch awaiting merge. */
  async function readyTickets(state: ProjectState): Promise<ReadyTicket[] | undefined> {
    const { executor } = await state.worker.runConfig();
    if (executor === undefined) return undefined;
    // A poll in flight may have read the tracker before the last run wrote to it.
    await state.polling;
    await refresh(state);
    const { tickets } = state.view;
    const closedIds = new Set(tickets.filter((ticket) => ticket.state === "closed").map((ticket) => ticket.id));
    const awaiting = new Set(existingStore(state)?.awaitingMerge().map(({ ticket }) => ticket));
    return tickets
      .filter(
        (ticket) =>
          ticket.state === "open" &&
          ticket.stage === executor.ready &&
          ticket.blockedBy.every((blocker) => closedIds.has(blocker)) &&
          !state.questions.has(ticket.id) &&
          !awaiting.has(ticket.id) &&
          !state.looping.has(ticket.id) &&
          !hasActiveRun(state.project.name, ticket.id),
      )
      .map(({ id, title, labels }) => ({ id, title, labels, changeKey: state.cache.get(id)?.changeKey ?? "" }));
  }

  /** One planner pass in the repo; its output names the tickets to run. */
  async function plan(state: ProjectState, tickets: ReadyTicket[]): Promise<string> {
    const config = await state.worker.runConfig();
    const role = config.roles?.planner;
    const template = config.prompts?.plan;
    if (role === undefined) throw new Error("workflow.roles.planner is not set");
    if (template === undefined) throw new Error("workflow.prompts.plan is not set");
    const { note, ...options } = await startOptions(state, "planner", role, { WORKBAY_HOME: home, WORKBAY_PROJECT: state.project.name });
    broadcast({ type: "executor", project: state.project.name, event: "plan", tickets: tickets.map((ticket) => ticket.id), model: options.model, ...(note === undefined ? {} : { note }) });
    const { output } = await agents.run({
      cwd: state.project.path,
      prompt: template.replaceAll("{{TICKETS}}", JSON.stringify(tickets)),
      ...options,
      ...cut(state),
    });
    return output;
  }

  /** The role's model (by the ticket's label), effort and timeout, then each plugin's preStart. */
  async function startOptions(state: ProjectState, name: Role, role: RoleConfig, env: Record<string, string>, ticket?: Ticket) {
    const proposed = { ...roleFor(role, ticket?.labels ?? []), ...(role.timeoutMs === undefined ? {} : { timeoutMs: role.timeoutMs }), env };
    const input = ticket === undefined ? {} : { ticket: { id: ticket.id, title: ticket.title, body: ticket.body, labels: ticket.labels } };
    return state.worker.preStart({ role: name, ...input, proposed });
  }

  /** Waits `ms`, or less when the daemon closes or an executor stops. */
  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        wakers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      wakers.add(wake);
    });
  }

  /** Tells the project's plugins; their errors go to the event stream, never into the run. */
  async function lifecycle<Event extends LifecycleEvent>(state: ProjectState, event: Event, info: LifecycleInfo[Event]): Promise<void> {
    const errors = await state.worker.lifecycle(event, info).catch((error: unknown) => [String(error)]);
    for (const error of errors) broadcast({ type: "plugin-error", project: state.project.name, event, error });
  }

  function startExecutor(state: ProjectState): Promise<void> {
    const project = state.project.name;
    /** How each implemented ticket's run ended, until its branch passes review and the gates. */
    const endings = new Map<string, Ending>();
    return runExecutor(
      {
        ready: () => readyTickets(state),
        plan: (tickets) => plan(state, tickets),
        async implement(ticket) {
          // A run started by hand on the ticket in the meantime answers 409; that ticket is busy anyway.
          if (hasActiveRun(project, ticket)) return false;
          const ending = await startRun(state, ticket, state.abort?.signal).done;
          if (ending.signal === undefined) return false;
          endings.set(ticket, ending);
          return true;
        },
        review: (ticket) => review(state, ticket),
        verify: (ticket) => verify(state, ticket),
        async awaitMerge(ticket) {
          storeOf(state).awaitMerge(ticket, branchOf(ticket), endings.get(ticket) ?? {}, new Date().toISOString());
          endings.delete(ticket);
        },
        merge: () => merge(state),
        async settings() {
          const { executor } = await state.worker.runConfig();
          return { parallelism: executor?.parallelism ?? 3, maxPlannerFailures: executor?.maxPlannerFailures ?? 3 };
        },
        idle(ms) {
          broadcast({ type: "executor", project, event: "idle", waitMs: ms });
          return sleep(ms);
        },
        stopped: () => closed || state.stop !== undefined,
        halted: () => state.stop === "hard",
        lifecycle: (event, info) => lifecycle(state, event, info),
      },
      idleMs,
    );
  }

  function withPrompt(template: string | undefined, ticket: string): { prompt?: string } {
    return template === undefined ? {} : { prompt: template.replaceAll("{{TICKET}}", ticket) };
  }

  function setWaiting(session: Session, waiting: boolean): void {
    if (session.view.waiting === waiting) return;
    session.view.waiting = waiting;
    broadcast({ type: "session-changed", session: session.view.id });
  }

  /** A Claude Code hook, bound to its session by session_id (the daemon launches claude with --session-id); answers a `PreToolUse` with its decision. */
  function receiveHook(body: Record<string, unknown>): HookJSONOutput {
    const session = sessions.get(String(body.session_id));
    if (session === undefined) throw new HttpError(404, `no session ${String(body.session_id)}`);
    const event = body.hook_event_name;
    if (!isHookEvent(event)) throw new HttpError(400, `unknown hook event ${String(event)}`);
    session.hooked = true;
    clearTimeout(session.quiet);
    fireOn(projectNamed(session.view.project), session.view.ticket, event, body);
    if (event === "PreToolUse") {
      setWaiting(session, false);
      const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
      return preToolUseDecision({ tool_name: String(body.tool_name), tool_input: body.tool_input, ...(cwd === undefined ? {} : { cwd }) }, session.cwd);
    }
    if (event === "Stop") {
      if (typeof body.last_assistant_message === "string") session.view.lastMessage = body.last_assistant_message;
      setWaiting(session, true);
    } else if (event === "StopFailure") {
      failTurn(session, [body.error, body.error_details, body.message].find((text) => typeof text === "string") ?? "the agent failed");
    } else {
      if (event === "UserPromptSubmit") clearTurnFailure(session);
      setWaiting(session, false);
    }
    return {};
  }

  /** One turn failed on an API error; claude is back at its prompt, so the session stays running and the operator retries in the same tab. */
  function failTurn(session: Session, error: string): void {
    const { view } = session;
    view.error = error;
    view.waiting = true;
    session.store.update(view.id, { error });
    broadcast({ type: "inbox-changed" });
    broadcast({ type: "session-changed", session: view.id });
  }

  /** The operator retried: the failed turn's error and its inbox item go. */
  function clearTurnFailure(session: Session): void {
    if (session.view.error === undefined) return;
    dropFailure(session);
    broadcast({ type: "session-changed", session: session.view.id });
  }

  /** The session's error goes from its view, its stored row (reopened as running) and the inbox. */
  function dropFailure({ view, store }: Session): void {
    delete view.error;
    store.reopen(view.id);
    broadcast({ type: "inbox-changed" });
  }

  /** Each project's inbox items, ordered by the project's `priority`; projects with nothing are left out. */
  async function inbox(): Promise<InboxSection[]> {
    const sections = await Promise.all([...projects.values()].map(inboxOf));
    return sections.filter((section) => section.items.length > 0);
  }

  async function inboxOf(state: ProjectState): Promise<InboxSection> {
    const project = state.project.name;
    const byId = new Map(state.view.tickets.map((view) => [view.id, view]));
    const withTicket = (item: Omit<InboxItem, "project" | "title" | "blocking">): InboxItem => ({
      ...item,
      project,
      title: byId.get(item.ticket)?.title ?? "",
      blocking: (byId.get(item.ticket)?.blocking ?? []).filter((id) => byId.get(id)?.state !== "closed").length,
    });
    const parentsOf = (ticket: string): { id: string; title: string }[] => {
      const parents = [];
      const seen = new Set([ticket]);
      for (let id = byId.get(ticket)?.parent; id !== undefined && !seen.has(id); id = byId.get(id)?.parent) {
        seen.add(id);
        parents.push({ id, title: byId.get(id)?.title ?? "" });
      }
      return parents;
    };
    const items: InboxItem[] = [];
    for (const { view } of sessions.values()) {
      if (view.project !== project || view.status !== "running" || !view.waiting || view.error !== undefined) continue;
      items.push(withTicket({ id: `waiting:${view.id}`, kind: "waiting", ticket: view.ticket, reason: view.lastMessage ?? "waits for input", url: view.url, since: view.startedAt }));
    }
    for (const [ticket, { since, ...question }] of state.questions) {
      items.push({ ...withTicket({ id: `question:${project}:${ticket}`, kind: "question", ticket, reason: question.question, since }), question, parents: parentsOf(ticket) });
    }
    // A project without a database yet has no failures and no dismissals; reading the inbox does not create one.
    const store = existingStore(state);
    for (const failed of store?.failures() ?? []) {
      const url = failed.mode === "pty" ? { url: `/sessions/${failed.id}` } : {};
      items.push(withTicket({ id: `failure:${failed.id}`, kind: "failure", ticket: failed.ticket, reason: failed.error, since: failed.since, ...url }));
    }
    for (const { ticket, failedMerges, since } of store?.awaitingMerge() ?? []) {
      if (failedMerges >= maxFailedMerges) items.push(withTicket({ id: `failure:merge:${project}:${ticket}`, kind: "failure", ticket, reason: "merge failed", since }));
    }
    for (const [ticket, { fixRuns, since }] of state.looping) {
      items.push(withTicket({ id: `loop:${project}:${ticket}`, kind: "loop", ticket, reason: `${fixRuns} fix runs; the executor leaves it to you`, since }));
    }
    for (const [ticket, { flags, since }] of state.flagged) items.push(withTicket({ id: `flag:${project}:${ticket}`, kind: "flag", ticket, reason: flags.join("; "), since }));
    for (const view of state.view.tickets) {
      const id = `follow-up:${project}:${view.id}`;
      if (view.followUpOf === undefined || view.state !== "open" || store?.isDismissed(id) === true) continue;
      items.push(withTicket({ id, kind: "follow-up", ticket: view.id, reason: `follow-up of #${view.followUpOf}`, since: view.updatedAt }));
    }
    for (const { view, rule } of state.cache.values()) {
      if (rule !== undefined) items.push(withTicket({ id: `rule:${project}:${view.id}`, kind: "rule", ticket: view.id, reason: rule, since: view.updatedAt }));
    }
    // A workflow that fails to load still has an inbox, in the default order.
    const priorities = await state.worker.priority(items).catch(() => items.map(defaultPriority));
    return { project, items: inboxOrder(items, priorities) };
  }

  function ask(state: ProjectState, ticket: string, run: string | undefined, question: Question): void {
    const since = new Date().toISOString();
    storeOf(state).ask(ticket, run, question, since);
    state.questions.set(ticket, { ...question, since });
    broadcast({ type: "inbox-changed" });
  }

  /**
   * A run that asked the human: its work goes on the branch as WIP, and the ticket to the human stage.
   * Gives why the ticket could not move, e.g. a workflow without `transition`; the question stands either way.
   */
  async function handToHuman(state: ProjectState, path: string, run: string, ticket: string, signalQuestion: string | undefined): Promise<string | undefined> {
    if (!state.questions.has(ticket)) {
      const question: Question = { question: signalQuestion ?? "the run ended with NEEDS-HUMAN", steps: [], options: [] };
      await state.worker.comment(ticket, shortQuestion(question));
      ask(state, ticket, run, question);
    }
    await commitWip(path, `WIP: run ${run} asked the human`);
    const { executor } = await state.worker.runConfig();
    try {
      await state.worker.transition(ticket, executor?.human ?? "ready-for-human");
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  }

  /** The operator's answer: a comment in the tracker, the brief of the ticket's next run, and the ticket to the agents or to triage. */
  async function answer(id: string, text: string, to: AnswerRoute): Promise<void> {
    const [, project, ticket] = /^question:([^:]+):(.+)$/.exec(id) ?? [];
    const state = [...projects.values()].find((candidate) => candidate.project.name === project);
    const question = ticket === undefined ? undefined : state?.questions.get(ticket);
    if (state === undefined || ticket === undefined || question === undefined) throw new HttpError(404, `no question ${id}`);
    const { executor } = await state.worker.runConfig();
    await state.worker.comment(ticket, `**Answer:** ${text}`);
    await state.worker.transition(ticket, to === "agent" ? (executor?.ready ?? "ready-for-agent") : (executor?.triage ?? "needs-triage"));
    storeOf(state).answer(ticket, text, to, new Date().toISOString());
    state.questions.delete(ticket);
    broadcast({ type: "inbox-changed" });
    await state.polling;
    await refresh(state);
  }

  /** The project whose inbox lists the failure item. */
  function projectOfFailure(id: string): ProjectState | undefined {
    return [...projects.values()].find((state) => state.store?.failures().some((failed) => `failure:${failed.id}` === id) === true);
  }

  /** The project and ticket of a `merge failed` item whose branch still awaits merge. */
  function awaitingMergeOf(id: string): { state: ProjectState; ticket: string } | undefined {
    const [, project, ticket] = /^failure:merge:([^:]+):(.+)$/.exec(id) ?? [];
    const state = [...projects.values()].find((candidate) => candidate.project.name === project);
    if (state === undefined || ticket === undefined) return undefined;
    return existingStore(state)?.awaitingMerge().some((branch) => branch.ticket === ticket) === true ? { state, ticket } : undefined;
  }

  /** The operator cleared a failure, a flag, a loop (its ticket goes back to the executor) or a follow-up; a waiting session clears only when it gets input. */
  async function dismiss(id: string): Promise<void> {
    const [kind, project, ticket] = id.split(":");
    const state = [...projects.values()].find((candidate) => candidate.project.name === project);
    const mergeFailure = awaitingMergeOf(id);
    const failed = kind === "failure" ? projectOfFailure(id) : undefined;
    // The branch still awaits merge; the merger tries it again from the next iteration.
    if (mergeFailure !== undefined) storeOf(mergeFailure.state).retryMerge(mergeFailure.ticket);
    else if (failed !== undefined) storeOf(failed).dismiss(id, new Date().toISOString());
    else if (kind === "flag" && ticket !== undefined && state?.flagged.delete(ticket) === true) {
      storeOf(state).unflag(ticket);
      await refresh(state);
    } else if (kind === "loop" && ticket !== undefined && state?.looping.has(ticket) === true) {
      // The loop goes back to the executor; the next maxFixRuns fix runs count from here.
      const base = (state.loopBase.get(ticket) ?? 0) + state.looping.get(ticket)!.fixRuns;
      state.loopBase.set(ticket, base);
      state.looping.delete(ticket);
      storeOf(state).unloop(ticket, base);
    } else if (kind === "follow-up" && state !== undefined) storeOf(state).dismiss(id, new Date().toISOString());
    else throw new HttpError(404, `no item ${id} to dismiss`);
    broadcast({ type: "inbox-changed" });
  }

  function sendStatus({ view, tabs }: Session): void {
    for (const tab of tabs) tab.send(JSON.stringify({ type: "status", status: view.status, title: view.title }));
  }

  /** A browser tab on the session: it gets the screen so far, then the live output; closing it leaves the PTY running. */
  function attachTab(session: Session, tab: WebSocket): void {
    tab.send(JSON.stringify({ type: "data", data: session.output }));
    session.tabs.add(tab);
    tab.on("close", () => session.tabs.delete(tab));
    tab.on("message", (data) => {
      const message = tabMessage(String(data));
      if (message === undefined || session.view.status !== "running") return;
      if (message.type === "input" && typeof message.data === "string") {
        // Without hooks, typing is the only sign the operator answered.
        if (!session.hooked) setWaiting(session, false);
        session.pty?.write(message.data);
      }
      if (message.type === "resize" && typeof message.cols === "number" && typeof message.rows === "number") session.pty?.resize(message.cols, message.rows);
    });
  }

  /** A reviewer pass on the ticket's branch, in its worktree; a blocked verdict undoes the reviewer's commits and comments the note. */
  async function review(state: ProjectState, ticket: string): Promise<boolean> {
    const config = await state.worker.runConfig();
    const role = config.roles?.reviewer;
    const template = config.prompts?.review;
    if (template === undefined) return true;
    if (role === undefined) throw new Error("workflow.roles.reviewer is not set");
    broadcast({ type: "executor", project: state.project.name, event: "review", ticket });
    const env = await sandbox.create({ project: state.project.name, repo: state.project.path, id: ticket, prepare: config.prepare ?? [] });
    const head = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: env.path })).stdout.trim();
    const { output } = await runner.run({
      cwd: env.path,
      prompt: fill(template, config, { TICKET: ticket }),
      model: role.model,
      ...(role.effort === undefined ? {} : { effort: role.effort }),
      env: { WORKBAY_HOME: home, WORKBAY_PROJECT: state.project.name, WORKBAY_TICKET: ticket },
      ...cut(state),
    });
    const verdict = verdictOf(output);
    if (verdict.sound) return true;
    await execFileAsync("git", ["reset", "--hard", head], { cwd: env.path });
    await state.worker.comment(ticket, `**Review blocked** the branch \`${env.branch}\`: ${verdict.note}`);
    return false;
  }

  /** The gates on the ticket's branch, in its worktree; the first that fails blocks the merge and is commented. */
  async function verify(state: ProjectState, ticket: string): Promise<boolean> {
    const config = await state.worker.runConfig();
    broadcast({ type: "executor", project: state.project.name, event: "verify", ticket });
    const env = await sandbox.create({ project: state.project.name, repo: state.project.path, id: ticket, prepare: config.prepare ?? [] });
    for (const gate of config.gates ?? []) {
      const result = await env.exec(gate);
      if (result.code === 0) continue;
      const tail = `${result.stdout}${result.stderr}`.trim().split("\n").slice(-20).join("\n");
      await state.worker.comment(ticket, `**Gates failed** on \`${env.branch}\`: \`${gate}\` exited with ${result.code}.\n\n\`\`\`\n${tail}\n\`\`\``);
      return false;
    }
    return true;
  }

  /**
   * The branches awaiting merge: a branch gone from the repo is dropped (its ticket is ready for a fix run); the
   * merger merges those not yet in the base (git tells) and not failed `maxFailedMerges` times in a row; plugins get
   * mergeDone with the merged branches; then each merged ticket is closed with its branch and worktree, or, when its
   * run needed the human, stays open with the question.
   */
  async function merge(state: ProjectState): Promise<void> {
    const store = existingStore(state);
    const awaiting = store?.awaitingMerge() ?? [];
    if (store === undefined || awaiting.length === 0) return;
    const config = await state.worker.runConfig();
    const role = config.roles?.merger;
    const template = config.prompts?.merge;
    const repo = state.project.path;
    const git = (...args: string[]) => execFileAsync("git", args, { cwd: repo }).then(() => true, () => false);
    const merged = (branch: string) => git("merge-base", "--is-ancestor", `refs/heads/${branch}`, "HEAD");
    const present: AwaitingMerge[] = [];
    for (const branch of awaiting) {
      if (await git("rev-parse", "--verify", "--quiet", `refs/heads/${branch.branch}`)) present.push(branch);
      else store.merged(branch.ticket);
    }
    const pending: AwaitingMerge[] = [];
    // Without a merge prompt no branch goes to the merger; a branch merged by hand still finishes below.
    if (template !== undefined) {
      for (const branch of present) {
        if (branch.failedMerges < maxFailedMerges && !(await merged(branch.branch))) pending.push(branch);
      }
    }
    if (pending.length > 0 && template !== undefined) {
      if (role === undefined) throw new Error("workflow.roles.merger is not set");
      broadcast({ type: "executor", project: state.project.name, event: "merge", tickets: pending.map(({ ticket }) => ticket) });
      await runner.run({
        cwd: repo,
        prompt: fill(template, config, { BRANCHES: JSON.stringify(pending.map(({ ticket, branch }) => ({ ticket, branch }))) }),
        model: role.model,
        ...(role.effort === undefined ? {} : { effort: role.effort }),
        env: { WORKBAY_HOME: home, WORKBAY_PROJECT: state.project.name },
        ...cut(state),
      });
    }
    const done: AwaitingMerge[] = [];
    for (const branch of present) {
      if (await merged(branch.branch)) done.push(branch);
      else if (pending.includes(branch) && state.stop !== "hard") {
        store.mergeFailed(branch.ticket, new Date().toISOString());
        if (branch.failedMerges + 1 >= maxFailedMerges) broadcast({ type: "inbox-changed" });
      }
    }
    if (done.length > 0) await lifecycle(state, "mergeDone", { merged: done.map(({ branch }) => branch) });
    for (const { ticket, signal, question } of done) {
      store.merged(ticket);
      if (signal === "NEEDS-HUMAN") {
        await state.worker.comment(ticket, `**Merged, left open for the human:** ${question ?? "the run ended with NEEDS-HUMAN"}`);
        continue;
      }
      await sandbox.remove({ project: state.project.name, repo, id: ticket });
      await state.worker.close(ticket);
    }
    await refresh(state);
  }

  /** One implementer pass in the ticket's worktree, castle-keep's implement step. */
  async function executeRun(state: ProjectState, store: RunStore, view: RunView, publish: (event: RunEvent) => void, stopSignal?: AbortSignal): Promise<Ending> {
    const run = view.id;
    publish({ type: "run-start", run, ticket: view.ticket, role: view.role });
    let env: Env | undefined;
    try {
      const config = await state.worker.runConfig();
      const role = config.roles?.implementer;
      const template = config.prompts?.implement;
      if (role === undefined) throw new Error("workflow.roles.implementer is not set");
      if (template === undefined) throw new Error("workflow.prompts.implement is not set");

      publish({ type: "phase", run, phase: "create" });
      env = await sandbox.create({ project: state.project.name, repo: state.project.path, id: view.ticket, prepare: config.prepare ?? [] });
      view.branch = env.branch;
      store.update(run, { worktree: env.path, branch: env.branch });

      publish({ type: "phase", run, phase: "agent" });
      const ticket = await state.worker.viewTicket(view.ticket);
      const plan = verificationPlanOf(ticket.body);
      if (!hasPlan(plan)) publish({ type: "flag", run, flag: noPlanFlag });
      const agentEnv = { WORKBAY_HOME: home, WORKBAY_PROJECT: state.project.name, WORKBAY_TICKET: view.ticket, WORKBAY_RUN: run };
      const { note, ...options } = await startOptions(state, "implementer", role, agentEnv, ticket);
      publish({ type: "agent-start", run, role: view.role, model: options.model, ...(note === undefined ? {} : { note }) });
      const dialog = store.takeAnswer(view.ticket);
      const answer = dialog === undefined ? undefined : `## The operator's answer\n\nYou asked: ${dialog.question}\n\nThe operator answered: ${dialog.answer}`;
      const largeChange = config.executor?.largeChange ?? defaultLargeChange;
      const brief = template.replaceAll("{{TICKET}}", view.ticket).replaceAll("{{VERIFICATION}}", planText(plan)).replaceAll("{{AUTONOMY}}", autonomyBrief(largeChange));
      const prompt = answer === undefined ? brief : `${brief}\n\n${answer}`;
      const outcome = await agents.run({ cwd: env.path, prompt, ...options, mcpUrl: `${url}/api/runs/${run}/mcp`, ...(stopSignal === undefined ? {} : { signal: stopSignal }) });
      const { signal, question } = outcome;
      const ending: Ending = { ...(signal === undefined ? {} : { signal }), ...(question === undefined ? {} : { question }) };
      publish({ type: "agent-end", run, ...ending });

      const artifacts = await env.collect(outcome);
      publish({ type: "agent-commits", run, commits: artifacts.commits });
      const implementerRuns = store.history(view.ticket).filter((entry) => entry.kind === "run" && entry.type === "implementer").length;
      const fixRuns = implementerRuns - 1 - (state.loopBase.get(view.ticket) ?? 0);
      const flags = riskFlags(artifacts.diff, { fixRun: implementerRuns > 1, largeChange });
      for (const flag of flags) publish({ type: "flag", run, flag });
      const since = new Date().toISOString();
      if (flags.length > 0) {
        state.flagged.set(view.ticket, { flags, since });
        store.flag(view.ticket, flags, since);
      }
      if (fixRuns >= maxFixRuns) {
        state.looping.set(view.ticket, { fixRuns, since });
        store.loop(view.ticket, fixRuns, since);
      }
      if (flags.length > 0 || fixRuns >= maxFixRuns) broadcast({ type: "inbox-changed" });
      if (signal === "NEEDS-HUMAN" || state.questions.has(view.ticket)) {
        const moved = await handToHuman(state, env.path, run, view.ticket, question);
        if (moved !== undefined) publish({ type: "flag", run, flag: `not moved to the human: ${moved}` });
      }
      view.status = statusOf(signal);
      store.update(run, {
        status: view.status,
        ended_at: new Date().toISOString(),
        diff: artifacts.diff,
        ...(artifacts.verificationReport === undefined ? {} : { verification: JSON.stringify(artifacts.verificationReport) }),
        ...ending,
        ...(outcome.sessionId === undefined ? {} : { session_id: outcome.sessionId }),
      });
      if (signal === "COMPLETE") await lifecycle(state, "branchReady", { ticket: view.ticket, branch: env.branch });
      publish({ type: "run-end", run, status: view.status });
      return ending;
    } catch (error) {
      view.status = "failed";
      let message = (error as Error).message;
      // The worktree stays; the work the run left in it goes on its branch for the operator to pick up.
      if (env !== undefined) {
        try {
          await commitWip(env.path, `WIP: interrupted run ${run}`);
        } catch (wip) {
          message += `; the WIP commit failed: ${(wip as Error).message}`;
        }
      }
      const endedAt = new Date().toISOString();
      store.update(run, { status: "failed", ended_at: endedAt, error: message });
      broadcast({ type: "inbox-changed" });
      publish({ type: "run-end", run, status: "failed", error: message });
      return {};
    }
  }

  /** The scope of an active run of the project, named by the run id the agent sends; a run that ended has none. */
  function scopeOf(run: string | undefined, project: string): RunScope | undefined {
    if (run === undefined) return undefined;
    const scope = scopes.get(run);
    if (scope === undefined) throw new HttpError(404, `no active run ${run}`);
    if (runs.get(run)?.project !== project) throw new HttpError(403, `run ${run} works on another project than ${project}`);
    return scope;
  }

  /** Both roads of the agent, the CLI and the MCP server, land here, so a question reaches the inbox from either. */
  async function perform(state: ProjectState, operation: TaskOperation, scope: RunScope | undefined): Promise<unknown> {
    let result: unknown;
    try {
      result = await performTask(state.worker, operation, scope);
    } catch (error) {
      if (error instanceof OutOfScope) throw new HttpError(403, error.message);
      throw error;
    }
    if (operation.op === "needs-human") {
      const { op, id, ...question } = operation;
      ask(state, id, scope?.run, question);
    }
    return result;
  }

  async function routeTask(state: ProjectState, method: string, rest: string[], request: IncomingMessage): Promise<[number, unknown]> {
    const header = request.headers["x-workbay-run"];
    const scope = scopeOf(typeof header === "string" ? header : undefined, state.project.name);
    const [id, sub] = rest;
    if (method === "POST" && id === undefined) {
      const body = await readBody(request);
      const parent = optionalString(body, "parent");
      const followUpOf = optionalString(body, "followUpOf");
      const operation: TaskOperation = {
        op: "create",
        title: stringField(body, "title"),
        body: stringField(body, "body"),
        ...(parent === undefined ? {} : { parent }),
        ...(followUpOf === undefined ? {} : { followUpOf }),
      };
      return [201, await perform(state, operation, scope)];
    }
    if (id === undefined) throw new HttpError(404, "not found");
    if (method === "GET" && sub === undefined) return [200, await perform(state, { op: "view", id }, scope)];
    let operation: TaskOperation;
    if (method === "PATCH" && sub === undefined) {
      const body = await readBody(request);
      const title = optionalString(body, "title");
      const text = optionalString(body, "body");
      operation = { op: "edit", id, ...(title === undefined ? {} : { title }), ...(text === undefined ? {} : { body: text }) };
    } else if (method === "POST" && sub === "comments") {
      operation = { op: "comment", id, body: stringField(await readBody(request), "body") };
    } else if (method === "POST" && sub === "blockers") {
      operation = { op: "block", id, blocker: stringField(await readBody(request), "blocker") };
    } else if (method === "POST" && sub === "needs-human") {
      const body = await readBody(request);
      const recommended = optionalString(body, "recommended");
      operation = {
        op: "needs-human",
        id,
        question: stringField(body, "question"),
        steps: stringList(body, "steps"),
        options: stringList(body, "options"),
        ...(recommended === undefined ? {} : { recommended }),
      };
    } else {
      throw new HttpError(404, "not found");
    }
    await perform(state, operation, scope);
    return [204, undefined];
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
      questions: new Map(),
      flagged: new Map(),
      looping: new Map(),
      loopBase: new Map(),
    };
    projects.set(project.path, state);
    await restoreSessions(state);
    watchWorkflow(state);
    // A worker that fails to load leaves no stages; the poll reports its error.
    state.stages = await state.worker.stages().catch(() => ({}));
    await refresh(state);
  }

  /** The executor's agents get the hard stop's signal. */
  function cut(state: ProjectState): { signal?: AbortSignal } {
    return state.abort === undefined ? {} : { signal: state.abort.signal };
  }

  function executorView(state: ProjectState): ExecutorView {
    const status = state.executor === undefined ? "stopped" : state.stop === undefined ? "running" : "stopping";
    return { status, ...(state.stop === undefined ? {} : { stop: state.stop }), ...(state.problems === undefined ? {} : { problems: state.problems }) };
  }

  function projectView(state: ProjectState): ProjectView & { executor: ExecutorView } {
    return { ...state.view, executor: executorView(state) };
  }

  function executorChanged(state: ProjectState): void {
    broadcast({ type: "executor", project: state.project.name, event: "status", ...executorView(state) });
  }

  /** Starts the project's executor after the preflight; its problems answer 422 and leave it stopped. */
  async function launchExecutor(state: ProjectState): Promise<void> {
    if (state.executor !== undefined || state.starting === true) throw new HttpError(409, `the executor of ${state.project.name} is already running`);
    state.starting = true;
    try {
      await startExecutorChecked(state);
    } finally {
      state.starting = undefined;
    }
  }

  async function startExecutorChecked(state: ProjectState): Promise<void> {
    const config = await state.worker.runConfig();
    if (config.executor === undefined) throw new HttpError(400, `the workflow of ${state.project.name} has no executor`);
    const problems = await preflight(state.project.path, config);
    if (problems.length > 0) {
      state.problems = problems;
      executorChanged(state);
      throw new HttpError(422, `preflight failed: ${problems.join("; ")}`);
    }
    const release = await takeLock(state.project.path);
    state.problems = undefined;
    state.stop = undefined;
    state.abort = new AbortController();
    state.executor = startExecutor(state).finally(async () => {
      await release();
      state.executor = undefined;
      state.stop = undefined;
      state.abort = undefined;
      executorChanged(state);
    });
    executorChanged(state);
  }

  /** Soft: no new agent starts, the ones running finish and the sound branches merge. Hard: the agents are cut, nothing merges. */
  function halt(state: ProjectState, mode: StopMode): void {
    if (state.executor === undefined) throw new HttpError(409, `the executor of ${state.project.name} is not running`);
    if (state.stop !== "hard") state.stop = mode;
    if (mode === "hard") state.abort?.abort();
    // The idle and limit waits end; the loop sees the stop.
    for (const wake of wakers) wake();
    executorChanged(state);
  }

  function watchWorkflow(state: ProjectState): void {
    try {
      // Only workflow.ts counts: the tracker's files and the adapters' logs live beside it in .workbay/.
      const watcher = watchDir(join(state.project.path, ".workbay"), (_event, filename) => {
        if (filename !== "workflow.ts") return;
        clearTimeout(state.reloadTimer);
        state.reloadTimer = setTimeout(() => void reload(state), reloadDebounceMs);
      });
      // A lost watch ends hot reload of this project only; the last loaded workflow keeps running.
      watcher.on("error", (error) => {
        watcher.close();
        state.configError = `workflow.ts is no longer watched: ${error.message}`;
        void refresh(state);
      });
      state.watcher = watcher;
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
    try {
      await routeOrFail(request, response, json);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      json(error.status, { error: error.message });
    }
  }

  async function routeOrFail(request: IncomingMessage, response: ServerResponse, json: (status: number, body: unknown) => void): Promise<void> {
    const actionCall = actionPath.exec(request.url ?? "");
    const [path = ""] = (request.url ?? "").split("?");
    const [api, collection, name, kind, ...rest] = path.split("/").slice(1).map(decodeURIComponent);
    if (api === "api" && collection === "projects" && name !== undefined && kind === "tasks") {
      const [status, body] = await routeTask(projectNamed(name), request.method ?? "GET", rest, request);
      if (status === 204) response.writeHead(204).end();
      else json(status, body);
    } else if (request.method === "POST" && api === "api" && collection === "projects" && name !== undefined && kind === "runs" && rest.length === 0) {
      const state = projectNamed(name);
      json(202, startRun(state, stringField(await readBody(request), "ticket")).view);
    } else if (api === "api" && collection === "runs" && name !== undefined && kind === "mcp" && rest.length === 0) {
      const run = runs.get(name);
      if (run === undefined) return json(404, { error: `no active run ${name}` });
      const state = projectNamed(run.project);
      const scope = scopeOf(name, run.project);
      await serveMcp(request, response, (operation) => perform(state, operation, scope));
    } else if (request.method === "POST" && api === "api" && collection === "projects" && name !== undefined && kind === "executor" && rest.length === 1) {
      const state = projectNamed(name);
      if (rest[0] === "start") await launchExecutor(state);
      else if (rest[0] === "stop") {
        const mode = stringField(await readBody(request), "mode");
        if (mode !== "soft" && mode !== "hard") throw new HttpError(400, "body.mode must be soft or hard");
        halt(state, mode);
      } else throw new HttpError(404, "not found");
      json(202, executorView(state));
    } else if (request.method === "GET" && api === "api" && collection === "projects" && name !== undefined && kind === "executor" && rest.length === 0) {
      json(200, executorView(projectNamed(name)));
    } else if (request.method === "GET" && path === "/api/header") {
      json(200, await header());
    } else if (request.method === "GET" && path === "/api/inbox") {
      json(200, await inbox());
    } else if (request.method === "POST" && api === "api" && collection === "inbox" && name !== undefined && kind === "dismiss" && rest.length === 0) {
      await dismiss(name);
      json(200, {});
    } else if (request.method === "POST" && api === "api" && collection === "inbox" && name !== undefined && kind === "answer" && rest.length === 0) {
      const body = await readBody(request);
      const to = body.to;
      if (to !== "agent" && to !== "triage") throw new HttpError(400, 'body.to must be "agent" or "triage"');
      await answer(name, stringField(body, "answer"), to);
      json(200, {});
    } else if (request.method === "GET" && path === "/api/runs") {
      json(200, [...runs.values()]);
    } else if (request.method === "POST" && path === "/api/hooks") {
      json(200, receiveHook(await readBody(request)));
    } else if (request.method === "GET" && path === "/api/sessions") {
      json(200, [...sessions.values()].map((session) => session.view));
    } else if (request.method === "GET" && path === "/api/now") {
      json(200, nowOrder([...sessions.values()].map((session) => session.view)));
    } else if (request.method === "GET" && api === "api" && collection === "sessions" && name !== undefined && kind === "context" && rest.length === 0) {
      const session = sessions.get(name);
      if (session === undefined) return json(404, { error: `no session ${name}` });
      json(200, await sessionContext(session));
    } else if (request.method === "POST" && api === "api" && collection === "sessions" && name !== undefined && kind === "resume" && rest.length === 0) {
      const session = sessions.get(name);
      if (session === undefined) return json(404, { error: `no session ${name}` });
      json(201, await resumeSession(session));
    } else if (request.method === "GET" && api === "api" && collection === "projects" && name !== undefined && kind === "tickets" && rest.length === 2 && rest[1] === "history") {
      json(200, storeOf(projectNamed(name)).history(rest[0]!));
    } else if (request.method === "GET" && api === "sessions" && collection !== undefined && name === undefined) {
      const session = sessions.get(collection);
      if (session === undefined) return json(404, { error: `no session ${collection}` });
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(sessionPage(session.view));
    } else if (request.method === "GET" && api === "assets" && collection !== undefined && isXtermAsset(collection)) {
      response.writeHead(200, { "content-type": collection.endsWith(".js") ? "text/javascript" : "text/css" });
      response.end(await xtermAsset(collection));
    } else if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(page);
    } else if (request.method === "GET" && request.url === "/api/projects") {
      json(200, [...projects.values()].map(projectView));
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
      if (action.kind === "pty") return json(201, await startSession(state, ticketId!, action));
      if (action.to === undefined) return json(501, { error: "sdk sessions are not built yet" });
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
      for (const wake of wakers) wake();
      await Promise.all([...projects.values()].map((state) => state.executor));
      await Promise.all(runsDone);
      for (const { view, pty, store, quiet } of sessions.values()) {
        clearTimeout(quiet);
        if (view.status !== "running") continue;
        pty?.kill();
        store.update(view.id, { status: "failed", ended_at: new Date().toISOString(), error: "the daemon stopped" });
      }
      for (const state of projects.values()) {
        state.watcher?.close();
        clearTimeout(state.reloadTimer);
        state.worker.stop();
        state.store?.close();
      }
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      for (const tab of terminals.clients) tab.terminate();
      terminals.close();
      await new Promise((resolve) => server.close(resolve));
      await rm(infoFile(home), { force: true });
    },
  };
}
