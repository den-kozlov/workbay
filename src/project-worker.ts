import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { RpcCall, WorkerMessage } from "./worker.ts";
import type { NewTicket, Ticket, TicketSummary } from "./source.ts";
import type { LifecycleEvent, LifecycleInfo, PluginHeader, PreStartInput, PreStartResult } from "./plugin.ts";
import type { InboxItem } from "./inbox.ts";
import type { RunConfig, StageView } from "./workflow.ts";

/** How long a call whose send failed waits for the worker's exit before it rejects with the send error. */
const sendFailureGraceMs = 5_000;

export class ProjectWorker {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private nextId = 1;
  private exited?: Error;
  private readonly ready: Promise<void>;

  constructor(projectPath: string) {
    this.child = fork(fileURLToPath(new URL("./worker.ts", import.meta.url)), [projectPath], {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "inherit", "pipe", "ipc"],
    });
    let stderr = "";
    this.child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    this.ready = new Promise((resolve, reject) => {
      this.child.on("message", (message: WorkerMessage) => {
        if ("ready" in message) return resolve();
        const call = this.pending.get(message.id);
        if (call === undefined) return;
        this.pending.delete(message.id);
        if ("error" in message) call.reject(new Error(message.error));
        else call.resolve(message.result);
      });
      this.child.on("exit", (code) => {
        const error = new Error(`workflow worker exited with code ${code}: ${stderr.trim()}`);
        this.exited = error;
        reject(error);
        for (const call of this.pending.values()) call.reject(error);
        this.pending.clear();
      });
    });
  }

  /** Resolves once workflow.ts has loaded; rejects with the load error when it does not. */
  loaded(): Promise<void> {
    return this.ready;
  }

  private async call(request: RpcCall): Promise<unknown> {
    await this.ready;
    if (this.exited !== undefined) throw this.exited;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      // With a callback, a send to a child whose channel already closed fails here instead of an uncaught 'error'.
      // A closed channel usually means the worker is exiting: the call stays pending so the exit handler rejects it
      // with the exit code; a worker that lives on past the grace gets the send error instead.
      this.child.send({ ...request, id }, (error) => {
        if (error === null) return;
        setTimeout(() => {
          if (!this.pending.delete(id)) return;
          reject(error);
        }, sendFailureGraceMs).unref();
      });
    });
  }

  listTickets(): Promise<TicketSummary[]> {
    return this.call({ method: "listTickets" }) as Promise<TicketSummary[]>;
  }

  viewTicket(id: string): Promise<Ticket> {
    return this.call({ method: "viewTicket", ticketId: id }) as Promise<Ticket>;
  }

  stateOf(ticket: Ticket): Promise<string> {
    return this.call({ method: "stateOf", ticket }) as Promise<string>;
  }

  stages(): Promise<Record<string, StageView>> {
    return this.call({ method: "stages" }) as Promise<Record<string, StageView>>;
  }

  async transition(ticketId: string, to: string): Promise<void> {
    await this.call({ method: "transition", ticketId, to });
  }

  async enter(ticket: Ticket, stage: string): Promise<void> {
    await this.call({ method: "enter", ticket, stage });
  }

  /** Calls the stage's `on[key]` handler, when it has one. */
  async on(ticket: Ticket, stage: string, key: string, event: unknown): Promise<void> {
    await this.call({ method: "on", ticket, stage, key, event });
  }

  /** The stage's `inbox` reason for the ticket. */
  async inbox(ticket: Ticket, stage: string): Promise<string | undefined> {
    return ((await this.call({ method: "inbox", ticket, stage })) as string | null) ?? undefined;
  }

  runConfig(): Promise<RunConfig> {
    return this.call({ method: "runConfig" }) as Promise<RunConfig>;
  }

  async comment(id: string, body: string): Promise<void> {
    await this.call({ method: "comment", ticketId: id, body });
  }

  async close(id: string): Promise<void> {
    await this.call({ method: "close", ticketId: id });
  }

  async edit(id: string, change: { title?: string; body?: string }): Promise<void> {
    await this.call({ method: "edit", ticketId: id, change });
  }

  create(ticket: NewTicket): Promise<{ id: string }> {
    return this.call({ method: "create", ticket }) as Promise<{ id: string }>;
  }

  async linkBlocker(id: string, blocker: string): Promise<void> {
    await this.call({ method: "linkBlocker", ticketId: id, blocker });
  }

  preStart(input: PreStartInput): Promise<PreStartResult> {
    return this.call({ method: "preStart", input }) as Promise<PreStartResult>;
  }

  /** The plugins' errors, as `plugin: message`. */
  lifecycle<Event extends LifecycleEvent>(event: Event, info: LifecycleInfo[Event]): Promise<string[]> {
    return this.call({ method: "lifecycle", event, info }) as Promise<string[]>;
  }

  header(): Promise<PluginHeader[]> {
    return this.call({ method: "header" }) as Promise<PluginHeader[]>;
  }

  /** The inbox priority of each item, by the workflow's `priority`. */
  priority(items: InboxItem[]): Promise<number[]> {
    return this.call({ method: "priority", items }) as Promise<number[]>;
  }

  stop(): void {
    this.child.kill();
  }
}
