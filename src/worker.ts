// Child process of the daemon, one per project: it loads the project's
// `.workbay/workflow.ts` and answers RPC calls over the IPC channel (D17).
import { createJiti } from "jiti";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NewTicket, Ticket } from "./source.ts";
import { applyPreStart, emitLifecycle, pluginHeaders, type LifecycleEvent, type LifecycleInfo, type PreStartInput } from "./plugin.ts";
import { defaultPriority, type InboxItem } from "./inbox.ts";
import { stageViews, type Workflow } from "./workflow.ts";

export type RpcCall =
  | { method: "listTickets" }
  | { method: "viewTicket"; ticketId: string }
  | { method: "stateOf"; ticket: Ticket }
  | { method: "stages" }
  | { method: "transition"; ticketId: string; to: string }
  | { method: "enter"; ticket: Ticket; stage: string }
  | { method: "on"; ticket: Ticket; stage: string; key: string; event: unknown }
  | { method: "inbox"; ticket: Ticket; stage: string }
  | { method: "runConfig" }
  | { method: "comment"; ticketId: string; body: string }
  | { method: "close"; ticketId: string }
  | { method: "edit"; ticketId: string; change: { title?: string; body?: string } }
  | { method: "create"; ticket: NewTicket }
  | { method: "linkBlocker"; ticketId: string; blocker: string }
  | { method: "preStart"; input: PreStartInput }
  | { method: "lifecycle"; event: LifecycleEvent; info: LifecycleInfo[LifecycleEvent] }
  | { method: "header" }
  | { method: "priority"; items: InboxItem[] };
export type RpcRequest = RpcCall & { id: number };

export type RpcResponse =
  | { id: number; result: unknown }
  | { id: number; error: string };

export type WorkerMessage = RpcResponse | { ready: true };

const projectPath = process.argv[2];
if (projectPath === undefined || process.send === undefined) {
  throw new Error("worker.ts runs as a forked child: fork(worker.ts, [projectPath])");
}
const send = process.send.bind(process);

const jiti = createJiti(import.meta.url, {
  moduleCache: false,
  alias: { workbay: fileURLToPath(new URL("./index.ts", import.meta.url)) },
});
let workflow: Workflow;
try {
  workflow = await jiti.import<Workflow>(join(projectPath, ".workbay", "workflow.ts"), { default: true });
} catch (error) {
  // The message alone (a syntax error, a zod path) reaches the operator; the stack is noise there.
  process.stderr.write((error as Error).message);
  process.exit(1);
}

async function handle(request: RpcRequest): Promise<unknown> {
  switch (request.method) {
    case "listTickets":
      return workflow.source.list();
    case "viewTicket":
      return workflow.source.view(request.ticketId);
    case "stateOf":
      return workflow.stateOf(request.ticket);
    case "stages":
      return stageViews(workflow);
    case "transition": {
      if (workflow.transition === undefined) throw new Error("the workflow defines no transition");
      const ticket = await workflow.source.view(request.ticketId);
      await workflow.transition({ ticket, source: workflow.source, to: request.to });
      return null;
    }
    case "enter":
      await workflow.stages?.[request.stage]?.onEnter?.({ ticket: request.ticket, source: workflow.source });
      return null;
    case "on":
      await workflow.stages?.[request.stage]?.on?.[request.key]?.({ ticket: request.ticket, source: workflow.source, event: request.event });
      return null;
    case "inbox":
      // IPC drops undefined; null is "no reason".
      return workflow.stages?.[request.stage]?.inbox?.(request.ticket) ?? null;
    case "runConfig": {
      const { roles, prompts, gates, prepare, executor } = workflow;
      return { roles, prompts, gates, prepare, executor };
    }
    case "preStart":
      return applyPreStart(workflow.plugins ?? [], request.input);
    case "lifecycle":
      return emitLifecycle(workflow.plugins ?? [], request.event, request.info as never);
    case "header":
      return pluginHeaders(workflow.plugins ?? []);
    case "priority":
      return request.items.map((item) => (workflow.priority ?? defaultPriority)(item));
    case "comment":
      return workflow.source.comment(request.ticketId, request.body);
    case "close":
      return workflow.source.close(request.ticketId);
    case "edit":
      return workflow.source.edit(request.ticketId, request.change);
    case "create":
      return workflow.source.create(request.ticket);
    case "linkBlocker":
      return workflow.source.linkBlocker(request.ticketId, request.blocker);
  }
}

process.on("message", (request: RpcRequest) => {
  handle(request).then(
    (result) => send({ id: request.id, result } satisfies RpcResponse),
    (error: unknown) => send({ id: request.id, error: String(error) } satisfies RpcResponse),
  );
});
send({ ready: true } satisfies WorkerMessage);
