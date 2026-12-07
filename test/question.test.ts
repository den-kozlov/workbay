import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import type { AgentOutcome, AgentRun, AgentRunner } from "../src/agent-runner.ts";
import { startDaemon, type Daemon } from "../src/daemon.ts";
import type { InboxItem, InboxSection } from "../src/inbox.ts";
import type { HistoryEntry } from "../src/runs.ts";
import type { Ticket } from "../src/source.ts";
import { makeHome } from "./stand.ts";

const exec = promisify(execFile);
const git = (cwd: string, ...args: string[]) => exec("git", args, { cwd });
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

const workflowSource = `import { defineWorkflow, localMd } from "workbay";

const stages = ["needs-triage", "ready-for-agent", "ready-for-human"];

export default defineWorkflow({
  source: localMd({ dir: new URL("./tickets", import.meta.url).pathname }),
  stateOf: (ticket) => ticket.labels.find((label) => stages.includes(label)) ?? "needs-triage",
  async transition({ ticket, source, to }) {
    await source.setLabels(ticket.id, [...ticket.labels.filter((label) => !stages.includes(label)), to]);
  },
  roles: { implementer: { model: "implementer" } },
  prompts: { implement: "Fix #{{TICKET}}." },
});
`;

/** The first run on a ticket asks the operator through the CLI and leaves a half-done file; later runs just keep their brief. */
class AskingRunner implements AgentRunner {
  prompts: string[] = [];

  async run(run: AgentRun): Promise<AgentOutcome> {
    this.prompts.push(run.prompt);
    if (this.prompts.length > 1) return { output: "" };
    await writeFile(join(run.cwd, "draft.txt"), "draft\n");
    await exec(
      process.execPath,
      ["--import", "tsx", cli, "task", "needs-human", "3", "--body", "Which API?", "--step", "Read the docs", "--step", "Tried REST", "--option", "REST", "--option", "GraphQL", "--recommend", "REST"],
      { env: { ...process.env, ...run.env } },
    );
    return { signal: "NEEDS-HUMAN", question: "Which API?", output: "<promise>NEEDS-HUMAN</promise>" };
  }
}

let daemon: Daemon;
let repo: string;
let home: string;
const runner = new AskingRunner();

before(async () => {
  repo = join(await mkdtemp(join(tmpdir(), "workbay-project-")), "sigma");
  await mkdir(join(repo, ".workbay", "tickets"), { recursive: true });
  const md = (id: string, title: string, extra: string) => writeFile(join(repo, ".workbay", "tickets", `${id}.md`), `---\ntitle: ${title}\nstatus: open\n${extra}---\n`);
  await md("1", "Spec", "");
  await md("2", "Feature", "parent: 1\n");
  await md("3", "Client", 'labels: ["ready-for-agent"]\nparent: 2\n');
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource);
  await writeFile(join(repo, ".gitignore"), ".workbay/\n");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "user.name", "t");
  await git(repo, "config", "user.email", "t@t");
  await git(repo, "add", ".gitignore");
  await git(repo, "commit", "-q", "-m", "init");
  home = await makeHome();
  daemon = await startDaemon({ home, pollMs: 50, runner });
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
});
after(() => daemon.close());

async function questionItem(): Promise<InboxItem | undefined> {
  const sections = (await (await fetch(`${daemon.url}/api/inbox`)).json()) as InboxSection[];
  return sections.flatMap((section) => section.items).find((item) => item.kind === "question");
}

async function run(): Promise<void> {
  const response = await fetch(`${daemon.url}/api/projects/sigma/runs`, { method: "POST", body: JSON.stringify({ ticket: "3" }) });
  assert.equal(response.status, 202);
  for (let tries = 0; tries < 250; tries++) {
    const runs = (await (await fetch(`${daemon.url}/api/runs`)).json()) as unknown[];
    if (runs.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("the run did not end");
}

async function view(): Promise<Ticket> {
  return (await (await fetch(`${daemon.url}/api/projects/sigma/tasks/3`)).json()) as Ticket;
}

async function stage(): Promise<string | undefined> {
  const [project] = (await (await fetch(`${daemon.url}/api/projects`)).json()) as { tickets: { id: string; stage: string }[] }[];
  return project?.tickets.find((candidate) => candidate.id === "3")?.stage;
}

test("a run that asks ends with a clean worktree and the ticket ready for the human", async () => {
  await run();
  const { stdout: files } = await git(repo, "show", "--name-only", "--format=%s", "workbay/ticket-3");
  assert.match(files, /^WIP: run .* asked the human\n\ndraft\.txt/);
  const { stdout: worktrees } = await git(repo, "worktree", "list", "--porcelain");
  const worktree = /worktree (.*)\n.*\nbranch refs\/heads\/workbay\/ticket-3/.exec(worktrees)?.[1];
  assert.equal((await git(worktree!, "status", "--porcelain")).stdout, "");
  assert.equal(await stage(), "ready-for-human");
});

test("the inbox card shows the question, the steps, the options and the parents", async () => {
  const item = await questionItem();
  assert.deepEqual(
    { project: item?.project, ticket: item?.ticket, title: item?.title, question: item?.question, parents: item?.parents },
    {
      project: "sigma",
      ticket: "3",
      title: "Client",
      question: { question: "Which API?", steps: ["Read the docs", "Tried REST"], options: ["REST", "GraphQL"], recommended: "REST" },
      parents: [
        { id: "2", title: "Feature" },
        { id: "1", title: "Spec" },
      ],
    },
  );
});

test("the tracker gets the question and the answer in short; the answer sends the ticket back and briefs its next run", async () => {
  const item = (await questionItem())!;
  const answered = await fetch(`${daemon.url}/api/inbox/${encodeURIComponent(item.id)}/answer`, { method: "POST", body: JSON.stringify({ answer: "GraphQL", to: "agent" }) });
  assert.equal(answered.status, 200);
  assert.equal(await questionItem(), undefined);
  assert.equal(await stage(), "ready-for-agent");
  assert.deepEqual(
    (await view()).comments.map((comment) => comment.body),
    ["**Needs human:** Which API?\nOptions: REST (recommended) / GraphQL", "**Answer:** GraphQL"],
  );

  await run();
  assert.match(runner.prompts[1]!, /^Fix #3\.\n\n## The operator's answer\n\nYou asked: Which API\?\n\nThe operator answered: GraphQL$/);
});

test("on the page the card shows the question; an option sent back to triage moves the ticket there", async () => {
  runner.prompts = [];
  await run();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(daemon.url);
    const card = page.locator('#inbox section[data-inbox="sigma"] .card.question');
    await card.waitFor();
    assert.equal(await card.locator(".what").textContent(), "Which API?");
    assert.equal(await card.locator(".parents").textContent(), "#2 Feature ← #1 Spec");
    assert.deepEqual(await card.locator(".steps li").allTextContents(), ["Read the docs", "Tried REST"]);
    assert.deepEqual(await card.locator(".options button").allTextContents(), ["REST (recommended)", "GraphQL"]);
    await card.locator(".options button", { hasText: "GraphQL" }).click();
    await card.locator(".to-triage").click();
    await card.waitFor({ state: "detached" });
  } finally {
    await browser.close();
  }
  assert.equal(await stage(), "needs-triage");
  assert.equal((await view()).comments.at(-1)?.body, "**Answer:** GraphQL");
});

test("after a restart the open question is back in the inbox; the ticket's history lists the question and the answer", async () => {
  runner.prompts = [];
  await run();
  await daemon.close();
  daemon = await startDaemon({ home, pollMs: 50, runner });
  const item = await questionItem();
  assert.equal(item?.reason, "Which API?");
  assert.deepEqual(item?.question, { question: "Which API?", steps: ["Read the docs", "Tried REST"], options: ["REST", "GraphQL"], recommended: "REST" });
  const answered = await fetch(`${daemon.url}/api/inbox/${encodeURIComponent(item!.id)}/answer`, { method: "POST", body: JSON.stringify({ answer: "REST", to: "agent" }) });
  assert.equal(answered.status, 200);
  const history = (await (await fetch(`${daemon.url}/api/projects/sigma/tickets/3/history`)).json()) as HistoryEntry[];
  const dialog = history.filter((entry) => entry.kind === "question" || entry.kind === "answer");
  assert.deepEqual(
    dialog.slice(0, 2).map(({ kind, type, status }) => ({ kind, type, status })),
    [
      { kind: "answer", type: "REST", status: "agent" },
      { kind: "question", type: "Which API?", status: "answered" },
    ],
  );
  assert.equal(dialog.length, 6);
  await run();
  assert.match(runner.prompts.at(-1)!, /The operator answered: REST$/);
});
