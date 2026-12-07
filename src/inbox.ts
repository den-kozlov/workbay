// The inbox: everything that waits for the operator, across projects, in the
// order the project's `priority(item)` gives.

/**
 * `waiting`: a PTY session waits for input; `question`: an AFK run asked the operator; `failure`: a run or a session failed;
 * `follow-up`: an open follow-up ticket; `flag`: a run flagged as risky; `loop`: a ticket that took too many fix runs;
 * `rule`: a ticket whose stage's `inbox(ticket)` gave a reason.
 */
export type InboxKind = "waiting" | "question" | "failure" | "follow-up" | "flag" | "loop" | "rule";

/** What an AFK agent asks with `workbay task needs-human`. */
export interface Question {
  question: string;
  /** What the agent already did. */
  steps: string[];
  options: string[];
  recommended?: string;
}

/** Where the operator sends the ticket with the answer: back to the agents or to triage. */
export type AnswerRoute = "agent" | "triage";

export interface InboxItem {
  id: string;
  kind: InboxKind;
  project: string;
  ticket: string;
  title: string;
  reason: string;
  /** How many open tickets this item's ticket blocks. */
  blocking: number;
  /** The session to open, for a waiting or failed session. */
  url?: string;
  /** The question of a `question` item, with the ticket's parents, nearest first. */
  question?: Question;
  parents?: { id: string; title: string }[];
  since: string;
}

export interface InboxSection {
  project: string;
  items: InboxItem[];
}

/** Waiting PTY sessions, then questions, then failures and loops, then flags, each by the tickets they block, then follow-ups. Higher comes first. */
export function defaultPriority(item: InboxItem): number {
  if (item.kind === "waiting") return 2_000_000;
  if (item.kind === "question") return 1_500_000;
  if (item.kind === "failure" || item.kind === "loop") return 1_000_000 + item.blocking;
  if (item.kind === "flag") return 500_000 + item.blocking;
  return item.blocking;
}

/** The items by priority, highest first; equal priorities keep the oldest first. */
export function inboxOrder(items: InboxItem[], priorities: number[]): InboxItem[] {
  return items
    .map((item, at) => ({ item, priority: priorities[at] ?? 0 }))
    .sort((a, b) => b.priority - a.priority || a.item.since.localeCompare(b.item.since))
    .map(({ item }) => item);
}
