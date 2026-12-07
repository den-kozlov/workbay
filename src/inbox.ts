// The inbox: everything that waits for the operator, across projects, in the
// order the project's `priority(item)` gives.

/** `waiting`: a PTY session waits for input; `failure`: a run or a session failed; `follow-up`: an open follow-up ticket. */
export type InboxKind = "waiting" | "failure" | "follow-up";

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
  since: string;
}

export interface InboxSection {
  project: string;
  items: InboxItem[];
}

/** Waiting PTY sessions, then failures by the number of tickets they block, then follow-ups. Higher comes first. */
export function defaultPriority(item: InboxItem): number {
  if (item.kind === "waiting") return 2_000_000;
  if (item.kind === "failure") return 1_000_000 + item.blocking;
  return item.blocking;
}

/** The items by priority, highest first; equal priorities keep the oldest first. */
export function inboxOrder(items: InboxItem[], priorities: number[]): InboxItem[] {
  return items
    .map((item, at) => ({ item, priority: priorities[at] ?? 0 }))
    .sort((a, b) => b.priority - a.priority || a.item.since.localeCompare(b.item.since))
    .map(({ item }) => item);
}
