// A fake `bd` for the beads adapter: it answers the commands the adapter runs
// from a store seeded with a fixture in the JSON shape of `bd show --json`.
import type { BdIssue, RunBd } from "../src/sources/beads.ts";

export function fakeBd(seed: BdIssue[] = []): { run: RunBd; calls: string[][] } {
  const issues = new Map(seed.map((issue) => [issue.id, structuredClone(issue)]));
  const calls: string[][] = [];
  let clock = 0;
  const tick = () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString();
  const get = (id: string | undefined) => {
    const issue = issues.get(id ?? "");
    if (issue === undefined) throw new Error(`Error: no issue found matching "${id}"`);
    return issue;
  };
  const touch = (issue: BdIssue) => (issue.updated_at = tick());
  const option = (args: string[], name: string) => {
    const at = args.indexOf(name);
    return at < 0 ? undefined : args[at + 1];
  };
  const options = (args: string[], name: string) => args.flatMap((arg, at) => (arg === name ? [args[at + 1]!] : []));
  const link = (from: BdIssue, to: BdIssue, type: string) => {
    (from.dependencies ??= []).push({ id: to.id, dependency_type: type });
    (to.dependents ??= []).push({ id: from.id, dependency_type: type });
    touch(from);
  };

  const run: RunBd = async (args) => {
    calls.push(args);
    const [command, id] = args;
    switch (command) {
      case "list":
        return JSON.stringify(
          [...issues.values()].map(({ description, dependencies, dependents, comments, ...listed }) => listed),
        );
      case "show":
        return JSON.stringify([get(id)]);
      case "update": {
        const issue = get(id);
        const removed = options(args, "--remove-label");
        issue.labels = [...(issue.labels ?? []).filter((label) => !removed.includes(label)), ...options(args, "--add-label")];
        issue.title = option(args, "--title") ?? issue.title;
        issue.description = option(args, "--description") ?? issue.description;
        const assignee = option(args, "--assignee");
        if (assignee !== undefined) issue.assignee = assignee;
        touch(issue);
        return "";
      }
      case "close":
        get(id).status = "closed";
        touch(get(id));
        return "";
      case "comment":
        (get(id).comments ??= []).push({ author: "tester", text: args[3]!, created_at: tick() });
        touch(get(id));
        return "";
      case "create": {
        const issue: BdIssue = {
          id: `bd-${issues.size + 1}`,
          title: id!,
          description: option(args, "--description") ?? "",
          status: "open",
          labels: option(args, "--labels")?.split(",") ?? [],
          updated_at: tick(),
        };
        issues.set(issue.id, issue);
        const parent = option(args, "--parent");
        if (parent !== undefined) link(issue, get(parent), "parent-child");
        return `${issue.id}\n`;
      }
      case "dep":
        link(get(args[2]), get(args[3]), option(args, "--type") ?? "blocks");
        return "";
      default:
        throw new Error(`fake bd: unknown command ${args.join(" ")}`);
    }
  };
  return { run, calls };
}
