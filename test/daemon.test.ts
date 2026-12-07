import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import { startDaemon } from "../src/daemon.ts";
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
  assert.deepEqual(await stand.projects(), [
    {
      name: "alpha",
      path,
      tickets: [
        { id: "1", title: "Fix the parser", stage: "ready-for-agent" },
        { id: "2", title: "Write the docs", stage: "needs-triage" },
      ],
    },
  ]);
  assert.deepEqual(await listProjects(stand.home), [{ name: "alpha", path }]);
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
  const beta = ((await stand.projects()) as { name: string; tickets: unknown[] }[]).find((p) => p.name === "beta");
  assert.deepEqual(beta?.tickets, [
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

test("a project's own adapter is polled, and only a ticket with a new change key is viewed again", async () => {
  const path = await stand.makeProject("zeta", [ticket("1", "Stays"), ticket("2", "Changes")]);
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
  const zeta = ((await stand.projects()) as { name: string; tickets: unknown[] }[]).find((p) => p.name === "zeta");
  assert.deepEqual(zeta?.tickets, [
    { id: "1", title: "Stays", stage: "none" },
    { id: "2", title: "Changes", stage: "done-soon" },
  ]);
});
