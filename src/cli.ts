#!/usr/bin/env -S node --import tsx
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DaemonAlreadyRunning, runningDaemon, startDaemon } from "./daemon.ts";
import { workbayHome } from "./home.ts";
import { init, InitError } from "./init.ts";
import { addProject, listProjects } from "./registry.ts";
import type { Ticket } from "./source.ts";

const usage = `Usage:
  workbay init [<path>] [--template <name>] [--repo <owner/name>] [--force]
  workbay daemon [--port <n>]
  workbay project add <path>
  workbay project list
  workbay task view <id> [--json]
  workbay task comment <id> (--body <text> | --body-file <file>)
  workbay task edit <id> [--title <text>] [--body <text> | --body-file <file>]
  workbay task create --title <text> (--body <text> | --body-file <file>) [--parent <id>] [--follow-up-of <id>]
  workbay task block <id> <blocker>
  workbay task needs-human <id> (--body <text> | --body-file <file>) [--step <text>]... [--option <text>]... [--recommend <text>]
The project is --project <name>, or WORKBAY_PROJECT, which a run sets for its agent.
In a run, WORKBAY_RUN limits writes to the run's ticket and the tickets it creates.`;

class UsageError extends Error {}

function flag(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  const value = args[at + 1];
  if (value === undefined) throw new UsageError(`${name} needs a value`);
  return value;
}

/** Every value of a flag given more than once. */
function flags(args: string[], name: string): string[] {
  return args.flatMap((arg, at) => (arg === name ? [flag(args.slice(at), name)!] : []));
}

async function bodyOf(args: string[]): Promise<string | undefined> {
  const file = flag(args, "--body-file");
  return file === undefined ? flag(args, "--body") : readFile(file, "utf8");
}

function formatTicket(ticket: Ticket): string {
  const lines = [`#${ticket.id} [${ticket.state}] ${ticket.title}`];
  if (ticket.labels.length > 0) lines.push(`labels: ${ticket.labels.join(", ")}`);
  if (ticket.parent !== undefined) lines.push(`parent: #${ticket.parent}`);
  if (ticket.blockedBy.length > 0) lines.push(`blocked by: ${ticket.blockedBy.map((id) => `#${id}`).join(", ")}`);
  lines.push("", ticket.body);
  for (const comment of ticket.comments) lines.push("", `--- ${comment.author} ${comment.createdAt}`, comment.body);
  return lines.join("\n");
}

/** `workbay task …` goes through the daemon, which owns the project's tracker. */
async function task(home: string, args: string[]): Promise<number> {
  const [subcommand, id, other] = args;
  const project = flag(args, "--project") ?? process.env.WORKBAY_PROJECT;
  if (project === undefined) throw new UsageError("no project: pass --project <name> or set WORKBAY_PROJECT");
  const daemon = await runningDaemon(home);
  if (daemon === undefined) {
    console.error("Workbay daemon is not running: start it with workbay daemon");
    return 1;
  }
  const run = process.env.WORKBAY_RUN;
  const call = async (method: string, path: string, body?: object): Promise<unknown> => {
    const response = await fetch(`${daemon.url}/api/projects/${encodeURIComponent(project)}/tasks${path}`, {
      method,
      headers: { "content-type": "application/json", ...(run === undefined ? {} : { "x-workbay-run": run }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 204) return undefined;
    const result = (await response.json()) as { error?: string };
    if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
    return result;
  };
  const ticketId = (value: string | undefined) => {
    if (value === undefined || value.startsWith("--")) throw new UsageError(`task ${subcommand} needs a ticket id`);
    return encodeURIComponent(value);
  };

  if (subcommand === "view") {
    const ticket = (await call("GET", `/${ticketId(id)}`)) as Ticket;
    console.log(args.includes("--json") ? JSON.stringify(ticket, null, 2) : formatTicket(ticket));
  } else if (subcommand === "comment") {
    const body = await bodyOf(args);
    if (body === undefined) throw new UsageError("task comment needs --body or --body-file");
    await call("POST", `/${ticketId(id)}/comments`, { body });
  } else if (subcommand === "edit") {
    const title = flag(args, "--title");
    const body = await bodyOf(args);
    await call("PATCH", `/${ticketId(id)}`, { title, body });
  } else if (subcommand === "create") {
    const title = flag(args, "--title");
    const body = await bodyOf(args);
    if (title === undefined || body === undefined) throw new UsageError("task create needs --title and --body or --body-file");
    const created = (await call("POST", "", { title, body, parent: flag(args, "--parent"), followUpOf: flag(args, "--follow-up-of") })) as { id: string };
    console.log(created.id);
  } else if (subcommand === "block") {
    if (other === undefined) throw new UsageError("task block needs <id> <blocker>");
    await call("POST", `/${ticketId(id)}/blockers`, { blocker: other });
  } else if (subcommand === "needs-human") {
    const question = await bodyOf(args);
    if (question === undefined) throw new UsageError("task needs-human needs --body or --body-file");
    const steps = flags(args, "--step");
    const options = flags(args, "--option");
    await call("POST", `/${ticketId(id)}/needs-human`, { question, steps, options, recommended: flag(args, "--recommend") });
  } else {
    throw new UsageError(`unknown task command: ${subcommand}`);
  }
  return 0;
}

async function main(args: string[]): Promise<number> {
  const home = workbayHome();
  const [command, subcommand, argument] = args;

  if (command === "init") {
    try {
      const pathArgument = args[1];
      const path = resolve(pathArgument === undefined || pathArgument.startsWith("--") ? "." : pathArgument);
      const written = await init({ path, template: flag(args, "--template"), repo: flag(args, "--repo"), force: args.includes("--force") });
      for (const file of written) console.log(`wrote ${file}`);
      return 0;
    } catch (error) {
      if (!(error instanceof InitError || error instanceof UsageError)) throw error;
      console.error(error.message);
      return 1;
    }
  }

  if (command === "daemon") {
    const portFlag = args.indexOf("--port");
    const port = portFlag === -1 ? 4646 : Number(args[portFlag + 1]);
    try {
      const daemon = await startDaemon({ home, port });
      console.log(`Workbay daemon listening at ${daemon.url}`);
      const stop = () => void daemon.close().then(() => process.exit(0));
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      return 0;
    } catch (error) {
      if (!(error instanceof DaemonAlreadyRunning)) throw error;
      console.error(error.message);
      return 1;
    }
  }

  if (command === "project" && subcommand === "add" && argument !== undefined) {
    const daemon = await runningDaemon(home);
    if (daemon === undefined) {
      const project = await addProject(home, argument);
      console.log(`Added ${project.name} (${project.path})`);
      return 0;
    }
    const response = await fetch(`${daemon.url}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: resolve(argument) }),
    });
    const body = (await response.json()) as { name?: string; path?: string; error?: string };
    if (!response.ok) {
      console.error(body.error);
      return 1;
    }
    console.log(`Added ${body.name} (${body.path})`);
    return 0;
  }

  if (command === "task") {
    try {
      return await task(home, args.slice(1));
    } catch (error) {
      console.error((error as Error).message);
      return error instanceof UsageError ? 2 : 1;
    }
  }

  if (command === "project" && subcommand === "list") {
    for (const project of await listProjects(home)) console.log(`${project.name}\t${project.path}`);
    return 0;
  }

  console.error(usage);
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
