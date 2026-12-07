// The agent's tracker operations (D: "Agent task CLI + MCP"). `workbay task …`
// and the daemon MCP server both land here, so both roads write the same thing.
import type { ProjectWorker } from "./project-worker.ts";
import type { Ticket } from "./source.ts";

export type TaskOperation =
  | { op: "view"; id: string }
  | { op: "comment"; id: string; body: string }
  | { op: "edit"; id: string; title?: string; body?: string }
  | { op: "create"; title: string; body: string; parent?: string; followUpOf?: string }
  | { op: "block"; id: string; blocker: string }
  | { op: "needs-human"; id: string; question: string };

/** What a run may write to: its own ticket and the follow-ups it created. Reads are open, as the agent reads the parent and blockers. */
export interface RunScope {
  ticket: string;
  created: Set<string>;
}

export class OutOfScope extends Error {
  constructor(id: string, scope: RunScope) {
    super(`ticket ${id} is outside the run on ticket ${scope.ticket}`);
  }
}

export function needsHumanComment(question: string): string {
  return `**Needs human:** ${question}`;
}

export async function performTask(worker: ProjectWorker, operation: TaskOperation, scope?: RunScope): Promise<Ticket | { id: string } | undefined> {
  if (scope !== undefined && operation.op !== "view" && operation.op !== "create" && operation.id !== scope.ticket && !scope.created.has(operation.id)) {
    throw new OutOfScope(operation.id, scope);
  }
  switch (operation.op) {
    case "view":
      return worker.viewTicket(operation.id);
    case "comment":
      return worker.comment(operation.id, operation.body);
    case "edit": {
      const { title, body } = operation;
      return worker.edit(operation.id, { ...(title === undefined ? {} : { title }), ...(body === undefined ? {} : { body }) });
    }
    case "create": {
      const { title, parent, followUpOf } = operation;
      const body = followUpOf === undefined ? operation.body : `${operation.body}\n\nFollow-up of #${followUpOf}.`;
      const created = await worker.create({ title, body, ...(parent === undefined ? {} : { parent }) });
      scope?.created.add(created.id);
      return created;
    }
    case "block":
      return worker.linkBlocker(operation.id, operation.blocker);
    case "needs-human":
      return worker.comment(operation.id, needsHumanComment(operation.question));
  }
}
