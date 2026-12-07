import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { RpcCall, WorkerMessage } from "./worker.ts";
import type { Ticket, TicketSummary } from "./source.ts";
import type { StageView } from "./workflow.ts";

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
      // With a callback, a send to a child whose channel already closed rejects this call instead of an uncaught 'error'.
      this.child.send({ ...request, id }, (error) => {
        if (error === null) return;
        this.pending.delete(id);
        reject(error);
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

  stop(): void {
    this.child.kill();
  }
}
