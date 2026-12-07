// The tracker `github`: the issues of one repository through the `gh` CLI.
//
// Flags and JSON follow gh 2.94+: `gh issue view --json parent,subIssues,
// blockedBy,blocking` and `gh issue create --parent/--blocked-by`. `list` is
// the cheap poll: it asks only the parent, the sub-issue total and the blockers,
// enough for the `changeKey`. The full relations cost a GraphQL query each, so
// `view` loads them and the daemon calls it only for a new `changeKey` (D15).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { allCapabilities, hashOf, type Ticket, type TicketSummary, type TaskSource } from "../source.ts";

const execFileAsync = promisify(execFile);

/** Runs `gh` with the arguments and returns its stdout; a failure rejects with its stderr in the message. */
export type RunGh = (args: string[]) => Promise<string>;

export interface GhLinked {
  number: number;
  state: "OPEN" | "CLOSED";
}

export interface GhListed {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  labels: { name: string }[];
  assignees: { login: string }[];
  updatedAt: string;
  parent: GhLinked | null;
  subIssuesSummary: { total: number };
  blockedBy: { nodes: GhLinked[] };
}

export interface GhIssue extends GhListed {
  body: string;
  subIssues: { nodes: GhLinked[] };
  blocking: { nodes: GhLinked[] };
  comments: { author: { login: string } | null; body: string; createdAt: string }[];
}

const listFields = "number,title,labels,state,assignees,updatedAt,parent,subIssuesSummary,blockedBy";
const viewFields = `${listFields},body,subIssues,blocking,comments`;

/** `gh` or the repository lacks a feature the adapter needs. */
export class GithubCapabilityError extends Error {}

function capabilityError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (/Unknown JSON field/.test(message))
    return new GithubCapabilityError(`gh is too old for issue relations, upgrade it to 2.94 or later: ${message}`, { cause: error });
  if (/HTTP 410/.test(message))
    return new GithubCapabilityError(`issues are disabled in this repository: ${message}`, { cause: error });
  return error;
}

function summaryOf(issue: GhListed): TicketSummary {
  const summary = {
    id: String(issue.number),
    title: issue.title,
    state: issue.state === "CLOSED" ? ("closed" as const) : ("open" as const),
    labels: issue.labels.map((label) => label.name),
    assignees: issue.assignees.map((assignee) => assignee.login),
    updatedAt: issue.updatedAt,
  };
  // GitHub keeps `updatedAt` when a sub-issue is linked (seen on this repository)
  // and may keep it when a blocker closes, so the key covers the relations too.
  const relations = {
    parent: issue.parent?.number ?? null,
    subIssues: issue.subIssuesSummary.total,
    blockedBy: issue.blockedBy.nodes.map((link) => [link.number, link.state]),
  };
  return { ...summary, changeKey: hashOf(JSON.stringify({ ...summary, ...relations })) };
}

const numbers = (links: GhLinked[]) => links.map((link) => String(link.number));

function ticketOf(issue: GhIssue): Ticket {
  return {
    ...summaryOf(issue),
    body: issue.body,
    ...(issue.parent ? { parent: String(issue.parent.number) } : {}),
    children: numbers(issue.subIssues.nodes),
    // A closed blocker no longer blocks: a ticket is ready with none open.
    blockedBy: numbers(issue.blockedBy.nodes.filter((link) => link.state === "OPEN")),
    blocking: numbers(issue.blocking.nodes),
    comments: issue.comments.map((comment) => ({
      author: comment.author?.login ?? "ghost",
      body: comment.body,
      createdAt: comment.createdAt,
    })),
  };
}

/** All open issues are listed; reaching this many is an error, never a silent cut. */
export const openLimit = 5000;
/** Only the most recent closed issues are listed: "Show closed" and `done` need no more. */
export const closedWindow = 200;

export function github(settings: { repo: string; cwd?: string; run?: RunGh }): TaskSource {
  const runGh: RunGh =
    settings.run ??
    (async (args) =>
      (await execFileAsync("gh", args, { cwd: settings.cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })).stdout);
  const run = async (args: string[]) => {
    try {
      return await runGh([...args, "--repo", settings.repo]);
    } catch (error) {
      throw capabilityError(error);
    }
  };
  const viewIssue = async (id: string) => JSON.parse(await run(["issue", "view", id, "--json", viewFields])) as GhIssue;
  const editIssue = (id: string, flags: string[]) => (flags.length > 0 ? run(["issue", "edit", id, ...flags]) : undefined);
  const changeFlags = (current: string[], wanted: string[], add: string, remove: string) => [
    ...current.filter((name) => !wanted.includes(name)).flatMap((name) => [remove, name]),
    ...wanted.filter((name) => !current.includes(name)).flatMap((name) => [add, name]),
  ];

  return {
    capabilities: allCapabilities,
    async list() {
      const listed = async (state: "open" | "closed", limit: number) =>
        JSON.parse(await run(["issue", "list", "--state", state, "--limit", String(limit), "--json", listFields])) as GhListed[];
      const [open, closed] = await Promise.all([listed("open", openLimit), listed("closed", closedWindow)]);
      if (open.length >= openLimit) {
        throw new Error(`gh issue list hit the limit of ${openLimit} open issues in ${settings.repo}; open issues past it would be lost`);
      }
      return [...open, ...closed].map(summaryOf);
    },
    view: async (id) => ticketOf(await viewIssue(id)),
    async setLabels(id, labels) {
      const current = (await viewIssue(id)).labels.map((label) => label.name);
      await editIssue(id, changeFlags(current, labels, "--add-label", "--remove-label"));
    },
    async assign(id, assignees) {
      const current = (await viewIssue(id)).assignees.map((assignee) => assignee.login);
      await editIssue(id, changeFlags(current, assignees, "--add-assignee", "--remove-assignee"));
    },
    async close(id) {
      await run(["issue", "close", id]);
    },
    async comment(id, body) {
      await run(["issue", "comment", id, "--body", body]);
    },
    async edit(id, change) {
      await editIssue(id, [
        ...(change.title === undefined ? [] : ["--title", change.title]),
        ...(change.body === undefined ? [] : ["--body", change.body]),
      ]);
    },
    async create(input) {
      const out = await run([
        "issue",
        "create",
        "--title",
        input.title,
        "--body",
        input.body,
        ...(input.labels ?? []).flatMap((label) => ["--label", label]),
        ...(input.parent === undefined ? [] : ["--parent", input.parent]),
      ]);
      const id = /\/issues\/(\d+)\s*$/.exec(out)?.[1];
      if (id === undefined) throw new Error(`gh issue create printed no issue URL: ${out}`);
      return { id };
    },
    async linkParent(child, parent) {
      await run(["issue", "edit", child, "--parent", parent]);
    },
    async linkBlocker(id, blocker) {
      await run(["issue", "edit", id, "--add-blocked-by", blocker]);
    },
  };
}
