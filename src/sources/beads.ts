// The tracker `beads`, carried over from castle-keep: the issues of a Beads
// database through the `bd` CLI.
//
// Flags and JSON follow Beads 1.3.x (steveyegge/beads), `bd ... --json`. The
// parent is the `parent-child` dependency, a blocker is a `blocks` one; any
// status but `closed` is open.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { allCapabilities, hashOf, type Ticket, type TicketSummary, type TaskSource } from "../source.ts";

const execFileAsync = promisify(execFile);

export interface BdDependency {
  id: string;
  dependency_type: string;
}

export interface BdIssue {
  id: string;
  title: string;
  description?: string;
  status: string;
  labels?: string[];
  assignee?: string;
  updated_at: string;
  dependencies?: BdDependency[];
  dependents?: BdDependency[];
  comments?: { author: string; text: string; created_at: string }[];
}

/** Runs `bd` with the arguments and returns its stdout. */
export type RunBd = (args: string[]) => Promise<string>;

function summaryOf(issue: BdIssue): TicketSummary {
  return {
    id: issue.id,
    title: issue.title,
    state: issue.status === "closed" ? "closed" : "open",
    labels: issue.labels ?? [],
    assignees: issue.assignee ? [issue.assignee] : [],
    updatedAt: issue.updated_at,
    // `bd list` gives no relations or comments: a change to them shows only through `updated_at`.
    changeKey: hashOf(JSON.stringify(issue)),
  };
}

function ticketOf(listed: TicketSummary, issue: BdIssue): Ticket {
  const linked = (links: BdDependency[] | undefined, type: string) =>
    (links ?? []).filter((link) => link.dependency_type === type).map((link) => link.id);
  const parent = linked(issue.dependencies, "parent-child")[0];
  return {
    ...listed,
    body: issue.description ?? "",
    ...(parent === undefined ? {} : { parent }),
    children: linked(issue.dependents, "parent-child"),
    blockedBy: linked(issue.dependencies, "blocks"),
    blocking: linked(issue.dependents, "blocks"),
    comments: (issue.comments ?? []).map((comment) => ({
      author: comment.author,
      body: comment.text,
      createdAt: comment.created_at,
    })),
  };
}

export function beads(settings: { cwd?: string; run?: RunBd } = {}): TaskSource {
  const run: RunBd =
    settings.run ??
    (async (args) =>
      (await execFileAsync("bd", args, { cwd: settings.cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })).stdout);
  const json = async <T>(args: string[]): Promise<T> => JSON.parse(await run([...args, "--json"])) as T;
  const list = async () => json<BdIssue[]>(["list", "--all", "--limit", "0"]);

  async function show(id: string): Promise<BdIssue> {
    const [issue] = await json<BdIssue[]>(["show", id, "--include-comments"]);
    if (issue === undefined) throw new Error(`no ticket ${id}`);
    return issue;
  }

  return {
    capabilities: allCapabilities,
    list: async () => (await list()).map(summaryOf),
    async view(id) {
      const listed = (await list()).find((issue) => issue.id === id);
      if (listed === undefined) throw new Error(`no ticket ${id}`);
      return ticketOf(summaryOf(listed), await show(id));
    },
    async setLabels(id, labels) {
      const current = (await show(id)).labels ?? [];
      const removed = current.filter((label) => !labels.includes(label));
      const added = labels.filter((label) => !current.includes(label));
      if (removed.length === 0 && added.length === 0) return;
      await run([
        "update",
        id,
        ...removed.flatMap((label) => ["--remove-label", label]),
        ...added.flatMap((label) => ["--add-label", label]),
      ]);
    },
    async assign(id, assignees) {
      if (assignees.length > 1) throw new Error(`a Beads issue has one assignee, got ${assignees.length}`);
      await run(["update", id, "--assignee", assignees[0] ?? ""]);
    },
    async close(id) {
      await run(["close", id, "--reason", "Closed by Workbay"]);
    },
    async comment(id, body) {
      await run(["comment", id, "--", body]);
    },
    async edit(id, change) {
      const flags = [
        ...(change.title === undefined ? [] : ["--title", change.title]),
        ...(change.body === undefined ? [] : ["--description", change.body]),
      ];
      if (flags.length > 0) await run(["update", id, ...flags]);
    },
    async create(input) {
      const out = await run([
        "create",
        input.title,
        "--description",
        input.body,
        "--silent",
        ...(input.labels?.length ? ["--labels", input.labels.join(",")] : []),
        ...(input.parent === undefined ? [] : ["--parent", input.parent]),
      ]);
      const id = out.trim().split("\n").pop()?.trim();
      if (!id) throw new Error("bd create printed no issue id");
      return { id };
    },
    async linkParent(child, parent) {
      await run(["dep", "add", child, parent, "--type", "parent-child"]);
    },
    async linkBlocker(id, blocker) {
      await run(["dep", "add", id, blocker]);
    },
  };
}
