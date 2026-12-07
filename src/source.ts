// The tracker contract (D19): an adapter hands out raw ticket data and write
// primitives; the stage is the workflow's `stateOf`. `list` is the cheap poll;
// `view` loads the relations and comments, and the daemon calls it only for a
// ticket whose `changeKey` is new.
import { createHash } from "node:crypto";

export interface Comment {
  author: string;
  body: string;
  createdAt: string;
}

/** What one cheap poll of the tracker gives for each ticket. */
export interface TicketSummary {
  id: string;
  title: string;
  state: "open" | "closed";
  labels: string[];
  assignees: string[];
  updatedAt: string;
  /** Changes whenever anything `view` returns changes. */
  changeKey: string;
}

export interface Ticket extends TicketSummary {
  body: string;
  parent?: string;
  children: string[];
  blockedBy: string[];
  blocking: string[];
  comments: Comment[];
}

export interface NewTicket {
  title: string;
  body: string;
  labels?: string[];
  parent?: string;
}

export type Capability = "labels" | "assign" | "close" | "comment" | "edit" | "create" | "parent" | "blocker";

export interface TaskSource {
  /** The write primitives this tracker has; any other one rejects with `UnsupportedCapability`. */
  capabilities: Record<Capability, boolean>;
  list(): Promise<TicketSummary[]>;
  view(id: string): Promise<Ticket>;
  setLabels(id: string, labels: string[]): Promise<void>;
  assign(id: string, assignees: string[]): Promise<void>;
  close(id: string): Promise<void>;
  comment(id: string, body: string): Promise<void>;
  edit(id: string, change: { title?: string; body?: string }): Promise<void>;
  create(ticket: NewTicket): Promise<{ id: string }>;
  linkParent(child: string, parent: string): Promise<void>;
  linkBlocker(id: string, blocker: string): Promise<void>;
}

export class UnsupportedCapability extends Error {
  constructor(
    readonly source: string,
    readonly capability: Capability,
  ) {
    super(`the ${source} tracker cannot ${capability}`);
  }
}

export const allCapabilities: Record<Capability, boolean> = {
  labels: true,
  assign: true,
  close: true,
  comment: true,
  edit: true,
  create: true,
  parent: true,
  blocker: true,
};

export function summaryOf(ticket: Ticket): TicketSummary {
  const { id, title, state, labels, assignees, updatedAt, changeKey } = ticket;
  return { id, title, state, labels, assignees, updatedAt, changeKey };
}

export function hashOf(content: string): string {
  return createHash("sha1").update(content).digest("hex").slice(0, 16);
}

/** A ticket as a tracker stores it: only the links it points along, no reverse ones. */
export type StoredTicket = Omit<Ticket, "children" | "blocking" | "changeKey">;

/** Fills `children` and `blocking` from the other tickets' `parent` and `blockedBy`. */
export function withReverseLinks(stored: StoredTicket, all: Iterable<StoredTicket>): Ticket {
  const others = [...all];
  const ticket = {
    ...stored,
    children: others.filter((other) => other.parent === stored.id).map((other) => other.id),
    blocking: others.filter((other) => other.blockedBy.includes(stored.id)).map((other) => other.id),
  };
  return { ...ticket, changeKey: hashOf(JSON.stringify(ticket)) };
}
