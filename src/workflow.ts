export interface Ticket {
  id: string;
  title: string;
  labels: string[];
  state: "open" | "closed";
}

export interface TrackerSource {
  list(): Promise<Ticket[]> | Ticket[];
}

export interface Workflow {
  source: TrackerSource;
  stateOf(ticket: Ticket): string;
}

export function defineWorkflow(workflow: Workflow): Workflow {
  return workflow;
}

/** A tracker held in memory; pass a function to read the tickets anew on each poll. */
export function memory(tickets: Ticket[] | (() => Ticket[])): TrackerSource {
  return { list: () => (typeof tickets === "function" ? tickets() : tickets) };
}
