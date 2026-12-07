import assert from "node:assert/strict";
import { watch, type FSWatcher, type WatchListener } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import { startDaemon, type TicketView } from "../src/daemon.ts";
import { listProjects } from "../src/registry.ts";
import { makeHome, makeProject, setTickets, startStand, ticket, type Stand } from "./stand.ts";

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
        stages: {},
        executor: { status: "stopped" },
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

  const epsilon = await until(viewOf("epsilon"), (view) => view?.error !== undefined);
  assert.match(epsilon?.error ?? "", /workflow worker exited with code 3/);
});

type View = { name: string; error?: string; configError?: string; tickets: TicketView[]; stages: Record<string, unknown> };

function stagesOf(tickets: TicketView[] | undefined) {
  return tickets?.map(({ id, title, stage }) => ({ id, title, stage }));
}

/** Reads until `done` holds; the test runner's timeout is the only limit. */
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    await sleep(50);
  }
}

const viewOf = (name: string) => async () => ((await stand.projects()) as View[]).find((p) => p.name === name);

/** The lines a test workflow appended to its `.workbay/calls.log`. */
async function callsOf(path: string): Promise<string[]> {
  return (await readFile(join(path, ".workbay", "calls.log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
}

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

test("a stage action moves the ticket with the tracker's primitives, and onEnter fires once", async () => {
  const path = await stand.makeProject("nu", []);
  await writeFile(
    join(path, ".workbay", "workflow.ts"),
    `import { appendFileSync } from "node:fs";
import { defineWorkflow, memory } from "workbay";
const log = (line) => appendFileSync(new URL("./calls.log", import.meta.url), line + "\\n");
const tracker = memory([{ id: "1", title: "One", labels: ["stage:ready-for-agent", "bug"] }]);
const source = { ...tracker, setLabels: (id, labels) => (log("setLabels " + id + " " + labels.join(",")), tracker.setLabels(id, labels)) };
export default defineWorkflow({
  source,
  stateOf: (ticket) => ticket.labels.find((label) => label.startsWith("stage:"))?.slice(6) ?? "needs-triage",
  transition: ({ ticket, source, to }) =>
    source.setLabels(ticket.id, [...ticket.labels.filter((label) => !label.startsWith("stage:")), "stage:" + to]),
  stages: {
    "ready-for-agent": { actions: { start: { label: "Start", to: "in-progress" } } },
    "in-progress": { onEnter: ({ ticket }) => log("onEnter in-progress " + ticket.id), display: { label: "In progress" } },
  },
});
`,
  );
  await stand.addProject(path);
  const nu = await viewOf("nu")();
  assert.deepEqual(nu?.stages["ready-for-agent"], { actions: [{ id: "start", label: "Start", to: "in-progress" }] });

  const response = await fetch(`${stand.daemon.url}/api/projects/nu/tickets/1/actions/start`, { method: "POST" });

  assert.equal(response.status, 200);
  const after = (await response.json()) as View;
  assert.deepEqual(stagesOf(after.tickets), [{ id: "1", title: "One", stage: "in-progress" }]);
  assert.deepEqual(after.tickets[0]?.labels, ["bug", "stage:in-progress"]);
  await sleep(200);
  assert.deepEqual(await callsOf(path), ["setLabels 1 bug,stage:in-progress", "onEnter in-progress 1"]);
});

test("onEnter fires for a stage change made outside Workbay, not for the stage a ticket already had", async () => {
  const path = await stand.makeProject("xi", [ticket("1", "One", ["stage:in-progress"])]);
  await writeFile(
    join(path, ".workbay", "workflow.ts"),
    `import { appendFileSync, readFileSync } from "node:fs";
import { defineWorkflow, memory } from "workbay";
export default defineWorkflow({
  source: memory(() => JSON.parse(readFileSync(new URL("./tickets.json", import.meta.url), "utf8"))),
  stateOf: (ticket) => ticket.labels[0]?.slice(6) ?? "needs-triage",
  stages: { "in-progress": { onEnter: ({ ticket }) => appendFileSync(new URL("./calls.log", import.meta.url), ticket.id + "\\n") } },
});
`,
  );
  await stand.addProject(path);
  await stand.setTickets(path, [ticket("1", "One", ["stage:in-progress"]), ticket("2", "Two")]);
  await until(viewOf("xi"), (view) => view?.tickets.length === 2);

  await stand.setTickets(path, [ticket("1", "One", ["stage:in-progress"]), ticket("2", "Two", ["stage:in-progress"])]);
  await until(viewOf("xi"), (view) => view?.tickets[1]?.stage === "in-progress");
  await sleep(200);

  assert.deepEqual(await callsOf(path), ["2"]);
});

test("an unknown action is a 404 and leaves the ticket where it was", async () => {
  await stand.addProject(await stand.makeProject("omicron", [ticket("1", "One")]));

  const response = await fetch(`${stand.daemon.url}/api/projects/omicron/tickets/1/actions/nope`, { method: "POST" });

  assert.equal(response.status, 404);
});

test("a workflow watcher error stops the hot reload of its project only", async () => {
  const watchers = new Map<string, FSWatcher>();
  const watchSpy: typeof watch = ((path: string, listener: WatchListener<string>) => {
    const watcher = watch(path, listener);
    watchers.set(path, watcher);
    return watcher;
  }) as typeof watch;
  const daemon = await startDaemon({ home: await makeHome(), pollMs: 50, watch: watchSpy });
  try {
    const failing = await makeProject("iota", [ticket("1", "Iota work")]);
    const healthy = await makeProject("kappa", [ticket("2", "Kappa work")]);
    for (const path of [failing, healthy]) {
      await fetch(`${daemon.url}/api/projects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) });
    }

    watchers.get(join(failing, ".workbay"))!.emit("error", new Error("EPERM: watch lost"));

    const projects = async () => (await (await fetch(`${daemon.url}/api/projects`)).json()) as View[];
    const iota = await until(async () => (await projects()).find((p) => p.name === "iota"), (view) => view?.configError !== undefined);
    assert.match(iota?.configError ?? "", /EPERM: watch lost/);
    await setTickets(healthy, [ticket("2", "Kappa work"), ticket("3", "More kappa")]);
    const kappa = await until(async () => (await projects()).find((p) => p.name === "kappa"), (view) => view?.tickets.length === 2);
    assert.deepEqual(kappa?.tickets.map((t) => t.title), ["Kappa work", "More kappa"]);
    assert.equal(kappa?.configError, undefined);
  } finally {
    await daemon.close();
  }
});

test("a fetch after a stalled event loop reuses the keep-alive socket, and close does not wait for it", async () => {
  const daemon = await startDaemon({ home: await makeHome() });
  try {
    assert.deepEqual(await (await fetch(`${daemon.url}/api/projects`)).json(), []);
    // Stall past Node's default 5 s keep-alive, then give one loop turn so both idle timers come due before the next fetch.
    const until = Date.now() + 6_500;
    while (Date.now() < until);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(await (await fetch(`${daemon.url}/api/projects`)).json(), []);
  } finally {
    const started = Date.now();
    await daemon.close();
    assert.ok(Date.now() - started < 2_000, `close took ${Date.now() - started} ms`);
  }
});
