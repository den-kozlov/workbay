// The agent's tracker operations (D: "Agent task CLI + MCP"). `workbay task …`
// and the daemon MCP server both land here, so both roads write the same thing.
import type { ProjectWorker } from "./project-worker.ts";
import type { Question } from "./inbox.ts";
import type { Ticket } from "./source.ts";

export type TaskOperation =
  | { op: "view"; id: string }
  | { op: "comment"; id: string; body: string }
  | { op: "edit"; id: string; title?: string; body?: string }
  | { op: "create"; title: string; body: string; parent?: string; followUpOf?: string }
  | { op: "block"; id: string; blocker: string }
  | ({ op: "needs-human"; id: string } & Question);

/** What a run may write to: its own ticket and the follow-ups it created. Reads are open, as the agent reads the parent and blockers. */
export interface RunScope {
  run: string;
  ticket: string;
  created: Set<string>;
}

export class OutOfScope extends Error {
  constructor(id: string, scope: RunScope) {
    super(`ticket ${id} is outside the run on ticket ${scope.ticket}`);
  }
}

/** The ticket an operation changes: `view` only reads, and `create` makes a new one. */
function writeTarget(operation: TaskOperation): string | undefined {
  return operation.op === "view" || operation.op === "create" ? undefined : operation.id;
}

export async function performTask(worker: ProjectWorker, operation: TaskOperation, scope?: RunScope): Promise<Ticket | { id: string } | undefined> {
  const target = writeTarget(operation);
  if (scope !== undefined && target !== undefined && target !== scope.ticket && !scope.created.has(target)) throw new OutOfScope(target, scope);
  switch (operation.op) {
    case "view":
      return worker.viewTicket(operation.id);
    case "comment":
      await worker.comment(operation.id, operation.body);
      return undefined;
    case "edit": {
      const { title, body } = operation;
      await worker.edit(operation.id, { ...(title === undefined ? {} : { title }), ...(body === undefined ? {} : { body }) });
      return undefined;
    }
    case "create": {
      const { title, parent, followUpOf } = operation;
      const body = followUpOf === undefined ? operation.body : `${operation.body}\n\nFollow-up of #${followUpOf}.`;
      const created = await worker.create({ title, body, ...(parent === undefined ? {} : { parent }) });
      scope?.created.add(created.id);
      return created;
    }
    case "block":
      await worker.linkBlocker(operation.id, operation.blocker);
      return undefined;
    case "needs-human":
      await worker.comment(operation.id, shortQuestion(operation));
      return undefined;
  }
}

/** The tracker's short form of a question: the question and the options; the steps stay in the daemon. */
export function shortQuestion({ question, options, recommended }: Question): string {
  const choices = options.map((option) => (option === recommended ? `${option} (recommended)` : option));
  return choices.length === 0 ? `**Needs human:** ${question}` : `**Needs human:** ${question}\nOptions: ${choices.join(" / ")}`;
}
