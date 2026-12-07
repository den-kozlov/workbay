#!/usr/bin/env -S node --import tsx
import { resolve } from "node:path";
import { DaemonAlreadyRunning, runningDaemon, startDaemon } from "./daemon.ts";
import { workbayHome } from "./home.ts";
import { addProject, listProjects } from "./registry.ts";

const usage = `Usage:
  workbay daemon [--port <n>]
  workbay project add <path>
  workbay project list`;

async function main(args: string[]): Promise<number> {
  const home = workbayHome();
  const [command, subcommand, argument] = args;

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

  if (command === "project" && subcommand === "list") {
    for (const project of await listProjects(home)) console.log(`${project.name}\t${project.path}`);
    return 0;
  }

  console.error(usage);
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
