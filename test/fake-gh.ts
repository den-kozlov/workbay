// A fake `gh` for the github adapter: it answers the `gh issue` commands the
// adapter runs from a store seeded in the JSON shape of `gh issue view --json`.
import type { GhIssue, GhLinked, RunGh } from "../src/sources/github.ts";

/** `issues` lets a test change an issue behind gh's back, without touching `updatedAt`. */
export function fakeGh(seed: GhIssue[] = []): { run: RunGh; calls: string[][]; issues: Map<string, GhIssue> } {
  const issues = new Map(seed.map((issue) => [String(issue.number), structuredClone(issue)]));
  const calls: string[][] = [];
  let clock = 0;
  const tick = () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString();
  const get = (id: string | undefined) => {
    const issue = issues.get(id ?? "");
    if (issue === undefined) throw new Error(`GraphQL: Could not resolve to an issue or pull request with the number of ${id}.`);
    return issue;
  };
  const option = (args: string[], name: string) => {
    const at = args.indexOf(name);
    return at < 0 ? undefined : args[at + 1];
  };
  const options = (args: string[], name: string) => args.flatMap((arg, at) => (arg === name ? [args[at + 1]!] : []));
  const ref = (issue: GhIssue): GhLinked => ({ number: issue.number, state: issue.state });
  // A blocker's state as gh reports it now, the seed's when the store lacks the issue.
  const fresh = (links: GhLinked[]) => links.map((link) => ({ ...link, state: issues.get(String(link.number))?.state ?? link.state }));
  // The relations `list` and `view` both report, derived from the store at the call.
  const relations = (issue: GhIssue) => ({
    subIssuesSummary: { total: issue.subIssues.nodes.length },
    blockedBy: { nodes: fresh(issue.blockedBy.nodes) },
  });
  const touch = (issue: GhIssue) => (issue.updatedAt = tick());
  const setParent = (child: GhIssue, parent: GhIssue) => {
    child.parent = ref(parent);
    parent.subIssues.nodes.push(ref(child));
    touch(child);
  };

  const run: RunGh = async (args) => {
    calls.push(args);
    if (option(args, "--repo") !== "acme/app") throw new Error(`fake gh: no --repo acme/app in ${args.join(" ")}`);
    const [, command, id] = args;
    switch (command) {
      case "list": {
        const state = option(args, "--state");
        return JSON.stringify(
          [...issues.values()]
            .filter((issue) => state === "all" || issue.state === state?.toUpperCase())
            .sort((a, b) => b.number - a.number)
            .slice(0, Number(option(args, "--limit") ?? 30))
            .map((issue) => ({
              number: issue.number,
              title: issue.title,
              labels: issue.labels,
              state: issue.state,
              assignees: issue.assignees,
              updatedAt: issue.updatedAt,
              parent: issue.parent,
              ...relations(issue),
            })),
        );
      }
      case "view":
        return JSON.stringify({ ...get(id), ...relations(get(id)) });
      case "edit": {
        const issue = get(id);
        const removed = options(args, "--remove-label");
        issue.labels = [
          ...issue.labels.filter((label) => !removed.includes(label.name)),
          ...options(args, "--add-label").map((name) => ({ name })),
        ];
        const unassigned = options(args, "--remove-assignee");
        issue.assignees = [
          ...issue.assignees.filter((assignee) => !unassigned.includes(assignee.login)),
          ...options(args, "--add-assignee").map((login) => ({ login })),
        ];
        issue.title = option(args, "--title") ?? issue.title;
        issue.body = option(args, "--body") ?? issue.body;
        const parent = option(args, "--parent");
        if (parent !== undefined) setParent(issue, get(parent));
        const blocker = option(args, "--add-blocked-by");
        if (blocker !== undefined) {
          issue.blockedBy.nodes.push(ref(get(blocker)));
          get(blocker).blocking.nodes.push(ref(issue));
        }
        touch(issue);
        return "";
      }
      case "close":
        get(id).state = "CLOSED";
        touch(get(id));
        return "";
      case "comment":
        get(id).comments.push({ author: { login: "tester" }, body: option(args, "--body")!, createdAt: tick() });
        touch(get(id));
        return "";
      case "create": {
        const issue: GhIssue = {
          number: issues.size + 1,
          title: option(args, "--title")!,
          body: option(args, "--body")!,
          state: "OPEN",
          labels: options(args, "--label").map((name) => ({ name })),
          assignees: [],
          updatedAt: tick(),
          parent: null,
          subIssuesSummary: { total: 0 },
          subIssues: { nodes: [] },
          blockedBy: { nodes: [] },
          blocking: { nodes: [] },
          comments: [],
        };
        issues.set(String(issue.number), issue);
        const parent = option(args, "--parent");
        if (parent !== undefined) setParent(issue, get(parent));
        return `https://github.com/acme/app/issues/${issue.number}\n`;
      }
      default:
        throw new Error(`fake gh: unknown command ${args.join(" ")}`);
    }
  };
  return { run, calls, issues };
}
