import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import { startDaemon, type TicketView } from "../src/daemon.ts";
import { listProjects } from "../src/registry.ts";
import { startStand, ticket, type Stand } from "./stand.ts";

let stand: Stand;
before(async () => (stand = await startStand()));
after(() => stand.daemon.close());

test("an added project shows its tracker tickets with the stage from stateOf", async () => {
  const path = await stand.makeProject("alpha", [
    ticket("1", "Fix the parser", ["stage:ready-for-agent"]),
    ticket("2", "Write the docs"),
    { ...ticket("3", "Old work"), state: "closed" },
  ]);

  const response = await stand.addProject(path);

  assert.equal(response.status, 201);
  const projects = (await stand.projects()) as View[];
  assert.deepEqual(
    projects.map((project) => ({ ...project, tickets: stagesOf(project.tickets) })),
    [
      {
        name: "alpha",
        path,
        tickets: [
          { id: "1", title: "Fix the parser", stage: "ready-for-agent" },
          { id: "2", title: "Write the docs", stage: "needs-triage" },
          { id: "3", title: "Old work", stage: "needs-triage" },
        ],
      },
    ],
  );
  assert.deepEqual(
    projects[0]?.tickets.map((ticket) => ticket.state),
    ["open", "open", "closed"],
  );
  assert.deepEqual(await listProjects(stand.home), [{ name: "alpha", path }]);
});

test("a ticket view carries the relations, labels, assignees and follow-up the tree shows", async () => {
  await stand.addProject(
    await stand.makeProject("mu", [
      ticket("1", "Spec", ["prd"]),
      { ...ticket("2", "Part", ["stage:ready-for-agent", "bug"]), parent: "1", blockedBy: ["3"], assignees: ["me"] },
      { ...ticket("3", "Blocker"), parent: "1", body: "Follow-up of #9.\nFound on the way." },
    ]),
  );

  const mu = ((await stand.projects()) as View[]).find((project) => project.name === "mu");

  assert.deepEqual(
    mu?.tickets.map(({ id, labels, assignees, parent, children, blockedBy, blocking, followUpOf }) => ({
      id,
      labels,
      assignees,
      parent,
      children,
      blockedBy,
      blocking,
      followUpOf,
    })),
    [
      { id: "1", labels: ["prd"], assignees: [], parent: undefined, children: ["2", "3"], blockedBy: [], blocking: [], followUpOf: undefined },
      { id: "2", labels: ["stage:ready-for-agent", "bug"], assignees: ["me"], parent: "1", children: [], blockedBy: ["3"], blocking: [], followUpOf: undefined },
      { id: "3", labels: [], assignees: [], parent: "1", children: [], blockedBy: [], blocking: ["2"], followUpOf: "9" },
    ],
  );
});

test("the event socket tells when a project's tickets change", async () => {
  const path = await stand.makeProject("beta", [ticket("1", "First")]);
  await stand.addProject(path);
  const socket = new WebSocket(`${stand.daemon.url.replace("http", "ws")}/api/events`);
  await new Promise((resolve) => socket.once("open", resolve));
  const event = new Promise((resolve) => socket.once("message", (data) => resolve(JSON.parse(String(data)))));

  await stand.setTickets(path, [ticket("1", "First"), ticket("2", "Second", ["stage:in-progress"])]);

  assert.deepEqual(await event, { type: "tickets-changed", project: "beta" });
  socket.close();
  const beta = ((await stand.projects()) as View[]).find((p) => p.name === "beta");
  assert.deepEqual(stagesOf(beta?.tickets), [
    { id: "1", title: "First", stage: "needs-triage" },
    { id: "2", title: "Second", stage: "in-progress" },
  ]);
});

test("a second daemon on the same home refuses to start", async () => {
  await assert.rejects(startDaemon({ home: stand.home }), /already running/);
});

test("a project whose workflow fails to load shows the error", async () => {
  const response = await stand.addProject("/nonexistent/broken");

  assert.equal(response.status, 201);
  const body = (await response.json()) as { error?: string };
  assert.match(body.error ?? "", /workflow worker exited/);
});

test("a project whose worker dies after loading shows the error and the daemon keeps serving", async () => {
  const path = await stand.makeProject("epsilon", []);
  await writeFile(
    join(path, ".workbay", "workflow.ts"),
    `import { defineWorkflow, memory } from "workbay";
export default defineWorkflow({ source: memory([]), stateOf: () => "none" });
setTimeout(() => process.exit(3), 100);
`,
  );
  await stand.addProject(path);

  await sleep(300);

  const epsilon = ((await stand.projects()) as { name: string; error?: string }[]).find((p) => p.name === "epsilon");
  assert.match(epsilon?.error ?? "", /workflow worker exited with code 3/);
});

type View = { name: string; error?: string; configError?: string; tickets: TicketView[] };

function stagesOf(tickets: TicketView[] | undefined) {
  return tickets?.map(({ id, title, stage }) => ({ id, title, stage }));
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await sleep(50);
  }
}

const viewOf = (name: string) => async () => ((await stand.projects()) as View[]).find((p) => p.name === name);

function workflowWithPrefix(prefix: string): string {
  return `import { defineWorkflow, memory } from "workbay";
export default defineWorkflow({
  source: memory([{ id: "1", title: "One", labels: ["${prefix}x"], state: "open" }]),
  stateOf: (ticket) => ticket.labels[0],
});
`;
}

test("a saved workflow.ts is picked up without restarting the daemon", async () => {
  const path = await stand.makeProject("zeta", []);
  const file = join(path, ".workbay", "workflow.ts");
  await writeFile(file, workflowWithPrefix("old-"));
  await stand.addProject(path);

  await writeFile(file, workflowWithPrefix("new-"));

  const zeta = await until(viewOf("zeta"), (view) => view?.tickets[0]?.stage === "new-x");
  assert.deepEqual(stagesOf(zeta?.tickets), [{ id: "1", title: "One", stage: "new-x" }]);
});

test("a broken workflow.ts keeps the last good version and shows why, until it is fixed", async () => {
  const path = await stand.makeProject("eta", []);
  const file = join(path, ".workbay", "workflow.ts");
  await writeFile(file, workflowWithPrefix("good-"));
  await stand.addProject(path);

  await writeFile(file, `import { defineWorkflow, memory } from "workbay";
export default defineWorkflow({ source: memory([]), stateOf: 42 });
`);
  let eta = await until(viewOf("eta"), (view) => view?.configError !== undefined);
  assert.match(eta?.configError ?? "", /workflow\.stateOf: expected a function/);
  assert.deepEqual(stagesOf(eta?.tickets), [{ id: "1", title: "One", stage: "good-x" }]);

  await writeFile(file, "export default {{{ syntax");
  eta = await until(viewOf("eta"), (view) => view?.configError !== undefined && !view.configError.includes("stateOf"));
  assert.ok(eta?.configError);
  assert.deepEqual(stagesOf(eta?.tickets), [{ id: "1", title: "One", stage: "good-x" }]);

  await writeFile(file, workflowWithPrefix("fixed-"));
  eta = await until(viewOf("eta"), (view) => view?.tickets[0]?.stage === "fixed-x");
  assert.equal(eta?.configError, undefined);
  assert.equal(eta?.error, undefined);
});

test("a dying worker of one project leaves the other project's worker running", async () => {
  const dying = await stand.makeProject("theta", []);
  await writeFile(
    join(dying, ".workbay", "workflow.ts"),
    `import { defineWorkflow, memory } from "workbay";
export default defineWorkflow({ source: memory([]), stateOf: () => "none" });
setTimeout(() => process.exit(4), 100);
`,
  );
  const healthy = await stand.makeProject("iota", [ticket("1", "Before")]);
  await stand.addProject(dying);
  await stand.addProject(healthy);
  await until(viewOf("theta"), (view) => view?.error !== undefined);

  await stand.setTickets(healthy, [ticket("1", "After", ["stage:in-progress"])]);

  const iota = await until(viewOf("iota"), (view) => view?.tickets[0]?.stage === "in-progress");
  assert.deepEqual(stagesOf(iota?.tickets), [{ id: "1", title: "After", stage: "in-progress" }]);
  assert.equal(iota?.error, undefined);
  assert.match((await viewOf("theta")())?.error ?? "", /exited with code 4/);
});

test("a project's own adapter is polled, and only a ticket with a new change key is viewed again", async () => {
  const path = await stand.makeProject("lambda", [ticket("1", "Stays"), ticket("2", "Changes")]);
  const fixture = fileURLToPath(new URL("./fixtures/viewed-source.ts", import.meta.url));
  await writeFile(
    join(path, ".workbay", "workflow.ts"),
    `import { defineWorkflow } from "workbay";
import { viewedSource } from ${JSON.stringify(fixture)};
export default defineWorkflow({ source: viewedSource(import.meta.dirname), stateOf: (ticket) => ticket.labels[0] ?? "none" });
`,
  );
  const views = async () => (await readFile(join(path, ".workbay", "views.log"), "utf8")).split("\n").filter(Boolean);
  await stand.addProject(path);
  await sleep(200);
  assert.deepEqual((await views()).toSorted(), ["1", "2"]);

  await stand.setTickets(path, [ticket("1", "Stays"), ticket("2", "Changes", ["done-soon"])]);
  await sleep(200);

  assert.deepEqual((await views()).toSorted(), ["1", "2", "2"]);
  const lambda = ((await stand.projects()) as View[]).find((p) => p.name === "lambda");
  assert.deepEqual(stagesOf(lambda?.tickets), [
    { id: "1", title: "Stays", stage: "none" },
    { id: "2", title: "Changes", stage: "done-soon" },
  ]);
});
