// A tracker held in memory: the fake of the tests and the smallest adapter.
import {
  allCapabilities,
  summaryOf,
  UnsupportedCapability,
  withReverseLinks,
  type Capability,
  type StoredTicket,
  type TaskSource,
} from "../source.ts";

export type TicketInput = Partial<StoredTicket> & { id: string; title: string };

function stored(input: TicketInput, now: string): StoredTicket {
  return {
    body: "",
    state: "open",
    labels: [],
    assignees: [],
    blockedBy: [],
    comments: [],
    updatedAt: now,
    ...input,
  };
}

/**
 * Pass an array for a tracker the primitives write to; pass a function to read
 * the tickets anew on each poll, and the tracker is read-only.
 */
export function memory(tickets: TicketInput[] | (() => TicketInput[]) = []): TaskSource {
  const now = () => new Date().toISOString();
  const store = new Map<string, StoredTicket>();
  if (Array.isArray(tickets)) for (const input of tickets) store.set(input.id, stored(input, now()));
  const all = (): StoredTicket[] =>
    Array.isArray(tickets) ? [...store.values()] : tickets().map((input) => stored(input, "1970-01-01T00:00:00.000Z"));
  const capabilities = Array.isArray(tickets)
    ? allCapabilities
    : (Object.fromEntries(Object.keys(allCapabilities).map((key) => [key, false])) as Record<Capability, boolean>);

  function view(id: string) {
    const tickets = all();
    const ticket = tickets.find((ticket) => ticket.id === id);
    if (ticket === undefined) throw new Error(`no ticket ${id}`);
    return withReverseLinks(ticket, tickets);
  }

  function write(capability: Capability, id: string, change: (ticket: StoredTicket) => void): void {
    if (!capabilities[capability]) throw new UnsupportedCapability("memory", capability);
    const ticket = store.get(id);
    if (ticket === undefined) throw new Error(`no ticket ${id}`);
    change(ticket);
    ticket.updatedAt = now();
  }

  return {
    capabilities,
    async list() {
      const tickets = all();
      return tickets.map((ticket) => summaryOf(withReverseLinks(ticket, tickets)));
    },
    view: async (id) => view(id),
    setLabels: async (id, labels) => write("labels", id, (ticket) => (ticket.labels = [...labels])),
    assign: async (id, assignees) => write("assign", id, (ticket) => (ticket.assignees = [...assignees])),
    close: async (id) => write("close", id, (ticket) => (ticket.state = "closed")),
    comment: async (id, body) =>
      write("comment", id, (ticket) => ticket.comments.push({ author: "workbay", body, createdAt: now() })),
    edit: async (id, change) =>
      write("edit", id, (ticket) => {
        if (change.title !== undefined) ticket.title = change.title;
        if (change.body !== undefined) ticket.body = change.body;
      }),
    async create(input) {
      if (!capabilities.create) throw new UnsupportedCapability("memory", "create");
      if (input.parent !== undefined) view(input.parent);
      const id = String(Math.max(0, ...[...store.keys()].map(Number).filter(Number.isInteger)) + 1);
      store.set(id, stored({ ...input, id, labels: [...(input.labels ?? [])] }, now()));
      return { id };
    },
    async linkParent(child, parent) {
      view(parent);
      write("parent", child, (ticket) => (ticket.parent = parent));
    },
    async linkBlocker(id, blocker) {
      view(blocker);
      write("blocker", id, (ticket) => {
        if (!ticket.blockedBy.includes(blocker)) ticket.blockedBy.push(blocker);
      });
    },
  };
}
