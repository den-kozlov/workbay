import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { WebSocket } from "ws";
import type { AgentRun, AgentRunner } from "../src/agent-runner.ts";
import { startDaemon, type Daemon } from "../src/daemon.ts";
import type { InboxSection } from "../src/inbox.ts";
import type { Ticket } from "../src/source.ts";
import { makeHome } from "./stand.ts";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

const workflowSource = `import { defineWorkflow, localMd } from "workbay";

export default defineWorkflow({
  source: localMd({ dir: new URL("./tickets", import.meta.url).pathname }),
  stateOf: (ticket) => ticket.labels[0] ?? "needs-triage",
  roles: { implementer: { model: "claude-test-model" } },
  prompts: { implement: "Fix ticket #{{TICKET}}." },
});
`;

/** The agent's side of the task operations: one road is the CLI, the other the run's MCP server. */
interface Road {
  close(): Promise<void>;
  view(id: string): Promise<Ticket>;
  comment(id: string, body: string): Promise<void>;
  edit(id: string, body: string): Promise<void>;
  create(title: string, body: string, followUpOf: string): Promise<string>;
  block(id: string, blocker: string): Promise<void>;
  needsHuman(id: string, question: string): Promise<void>;
}

function git(cwd: string, ...args: string[]) {
  return exec("git", args, { cwd });
}

function cliRoad(run: AgentRun): Road {
  const workbay = async (...args: string[]) =>
    (await exec(process.execPath, ["--import", "tsx", cli, "task", ...args], { env: { ...process.env, ...run.env } })).stdout.trim();
  return {
    view: async (id) => JSON.parse(await workbay("view", id, "--json")) as Ticket,
    comment: async (id, body) => void (await workbay("comment", id, "--body", body)),
    edit: async (id, body) => void (await workbay("edit", id, "--body", body)),
    create: (title, body, followUpOf) => workbay("create", "--title", title, "--body", body, "--follow-up-of", followUpOf),
    block: async (id, blocker) => void (await workbay("block", id, blocker)),
    needsHuman: async (id, question) => void (await workbay("needs-human", id, "--body", question)),
    close: async () => {},
  };
}

async function mcpRoad(run: AgentRun): Promise<Road> {
  const client = new Client({ name: "test-agent", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(run.mcpUrl)));
  const call = async (name: string, args: Record<string, string>) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    if (result.isError === true) throw new Error(text);
    return text;
  };
  return {
    view: async (id) => JSON.parse(await call("view", { id })) as Ticket,
    comment: async (id, body) => void (await call("comment", { id, body })),
    edit: async (id, body) => void (await call("edit", { id, body })),
    create: async (title, body, followUpOf) => (JSON.parse(await call("create", { title, body, followUpOf })) as { id: string }).id,
    block: async (id, blocker) => void (await call("block", { id, blocker })),
    needsHuman: async (id, question) => void (await call("needs-human", { id, question })),
    close: () => client.close(),
  };
}

/** The same agent session on either road: it works its ticket, then tries to write to another one. */
async function scenario(road: Road, ticket: string, outsider: string): Promise<string> {
  const followUp = await road.create("Follow-up", "Later.", ticket);
  await road.edit(ticket, "Edited body");
  await road.comment(ticket, "Progress");
  await road.block(ticket, followUp);
  await road.edit(followUp, "Later, edited.");
  await road.needsHuman(ticket, "Which API?");
  await assert.rejects(road.comment(outsider, "Not mine"), /outside the run on ticket/);
  assert.equal((await road.view(outsider)).title, "Outsider");
  return followUp;
}

class RoadRunner implements AgentRunner {
  runs: AgentRun[] = [];
  followUps = new Map<string, string>();
  outsider = "";
  roadOf = new Map<string, "cli" | "mcp">();
  /** A ticket whose run does only this, instead of the scenario. */
  instead = new Map<string, (run: AgentRun) => Promise<void>>();

  async run(run: AgentRun) {
    this.runs.push(run);
    const ticket = run.env.WORKBAY_TICKET!;
    const instead = this.instead.get(ticket);
    if (instead !== undefined) {
      await instead(run);
      return { output: "<promise>COMPLETE</promise>", signal: "COMPLETE" as const };
    }
    const road = this.roadOf.get(ticket) === "cli" ? cliRoad(run) : await mcpRoad(run);
    try {
      this.followUps.set(ticket, await scenario(road, ticket, this.outsider));
    } finally {
      await road.close();
    }
    return { output: "<promise>COMPLETE</promise>", signal: "COMPLETE" as const };
  }
}

let home: string;
let daemon: Daemon;
const runner = new RoadRunner();
const tasks = (path = "", project = "lambda") => `${daemon.url}/api/projects/${project}/tasks${path}`;

async function createTicket(title: string, project = "lambda"): Promise<string> {
  const response = await fetch(tasks("", project), { method: "POST", body: JSON.stringify({ title, body: "Body." }) });
  return ((await response.json()) as { id: string }).id;
}

async function view(id: string, project = "lambda"): Promise<Ticket> {
  return (await fetch(tasks(`/${id}`, project))).json() as Promise<Ticket>;
}

async function addProject(name: string): Promise<void> {
  const repo = join(await mkdtemp(join(tmpdir(), "workbay-project-")), name);
  await mkdir(join(repo, ".workbay", "tickets"), { recursive: true });
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource);
  await writeFile(join(repo, ".gitignore"), ".workbay/\n");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "add", ".gitignore");
  await git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
}

async function runTo(ticket: string): Promise<void> {
  const socket = new WebSocket(`${daemon.url.replace("http", "ws")}/api/events`);
  try {
    const ends = new Map<string, () => void>();
    const ended = new Set<string>();
    socket.on("message", (data) => {
      const message = JSON.parse(String(data));
      if (message.type !== "run-event" || message.event.type !== "run-end") return;
      ended.add(message.event.run);
      ends.get(message.event.run)?.();
    });
    await new Promise((resolve) => socket.on("open", resolve));
    const response = await fetch(`${daemon.url}/api/projects/lambda/runs`, { method: "POST", body: JSON.stringify({ ticket }) });
    assert.equal(response.status, 202);
    const { id } = (await response.json()) as { id: string };
    if (!ended.has(id)) await new Promise<void>((resolve) => ends.set(id, resolve));
  } finally {
    socket.close();
  }
}

before(async () => {
  home = await makeHome();
  daemon = await startDaemon({ home, pollMs: 50, runner });
  await addProject("lambda");
  await addProject("kappa");
});
after(() => daemon.close());

test("the CLI and the MCP server give the same tracker result, and both reject writes outside the run's ticket", async () => {
  runner.outsider = await createTicket("Outsider");
  const byCli = await createTicket("Ticket");
  const byMcp = await createTicket("Ticket");
  runner.roadOf.set(byCli, "cli").set(byMcp, "mcp");
  await runTo(byCli);
  await runTo(byMcp);

  const result = async (id: string) => {
    const ticket = await view(id);
    const followUp = await view(runner.followUps.get(id)!);
    return {
      body: ticket.body,
      comments: ticket.comments.map((comment) => comment.body),
      blockedBy: ticket.blockedBy.length,
      followUp: followUp.body.replace(`#${id}`, "#<ticket>"),
    };
  };
  const cliResult = await result(byCli);
  assert.deepEqual(cliResult, {
    body: "Edited body",
    comments: ["Progress", "**Needs human:** Which API?"],
    blockedBy: 1,
    followUp: "Later, edited.",
  });
  assert.deepEqual(await result(byMcp), cliResult);
  assert.deepEqual((await view(runner.outsider)).comments, []);
  const sections = (await (await fetch(`${daemon.url}/api/inbox`)).json()) as InboxSection[];
  const asked = sections.flatMap((section) => section.items).filter((item) => item.kind === "question").map((item) => item.ticket);
  assert.deepEqual(asked.sort(), [byCli, byMcp].sort());
});

test("a run hands its agent the daemon MCP server; the endpoint closes with the run", async () => {
  const run = runner.runs.at(-1)!;
  assert.match(run.mcpUrl, new RegExp(`^${daemon.url}/api/runs/[^/]+/mcp$`));
  const response = await fetch(run.mcpUrl, { method: "POST", body: "{}" });
  assert.equal(response.status, 404);
});

test("a follow-up created through the API carries its Follow-up line", async () => {
  const response = await fetch(tasks(), { method: "POST", body: JSON.stringify({ title: "F", body: "Do it.", followUpOf: "7" }) });
  const { id } = (await response.json()) as { id: string };
  assert.equal((await view(id)).body, "Do it.\n\nFollow-up of #7.");
});

test("a run's header cannot write to another project's ticket with the same id", async () => {
  const ticket = await createTicket("Ticket");
  let twin = await createTicket("Twin", "kappa");
  while (twin !== ticket) twin = await createTicket("Twin", "kappa");
  let status = 0;
  runner.instead.set(ticket, async (run) => {
    const response = await fetch(tasks(`/${twin}/comments`, "kappa"), {
      method: "POST",
      headers: { "x-workbay-run": run.env.WORKBAY_RUN! },
      body: JSON.stringify({ body: "Not my project" }),
    });
    status = response.status;
  });
  await runTo(ticket);
  assert.equal(status, 403);
  assert.deepEqual((await view(twin, "kappa")).comments, []);
});
