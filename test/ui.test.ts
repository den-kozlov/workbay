import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Locator } from "playwright";
import { RunStore } from "../src/runs.ts";
import { startStand, ticket, type Stand } from "./stand.ts";

let stand: Stand;
let browser: Browser;
before(async () => {
  stand = await startStand();
  browser = await chromium.launch();
});
after(async () => {
  await browser.close();
  await stand.daemon.close();
});

/** A row's id, title and stage. */
async function rowText(row: Locator): Promise<string[]> {
  return [await row.locator(".num").textContent(), await row.locator(".t").textContent(), await row.locator(".stage").textContent()].map(String);
}

async function ids(rows: Locator): Promise<string[]> {
  return rows.evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.id ?? ""));
}

test("the tree nests sub-issues under their parent, PRD and map alike, and colors only the project", async () => {
  await stand.addProject(
    await stand.makeProject("omega", [
      ticket("1", "Spec", ["prd"]),
      { ...ticket("2", "Part one", ["stage:in-progress"]), parent: "1" },
      { ...ticket("3", "Map", ["stage:wayfinder:map"]) },
      { ...ticket("4", "Decision", ["stage:needs-triage", "wayfinder:grilling"]), parent: "3", assignees: ["me"], updatedAt: new Date().toISOString() },
      { ...ticket("5", "Loose end"), body: "Follow-up of #2.", updatedAt: new Date(Date.now() - 3 * 3600_000).toISOString() },
    ]),
  );
  const page = await browser.newPage();
  await page.goto(stand.daemon.url);
  const section = page.locator('section[data-project="omega"]');
  await section.locator(".node").first().waitFor();

  assert.deepEqual(await ids(section.locator(":scope > .branch > .node")), ["1", "3", "5"]);
  assert.deepEqual(await ids(section.locator('.node[data-id="1"] ~ .kids > .branch > .node')), ["2"]);
  assert.deepEqual(await ids(section.locator('.node[data-id="3"] ~ .kids > .branch > .node')), ["4"]);
  assert.match(await section.locator("h2 .dot").evaluate((dot) => getComputedStyle(dot).backgroundColor), /^rgb\(/);

  const decision = section.locator('.node[data-id="4"]');
  assert.deepEqual(await decision.locator(".pill").allTextContents(), ["needs-triage", "wayfinder:grilling", "👤 me", "0m"]);
  assert.deepEqual(await section.locator('.node[data-id="5"] .pill').allTextContents(), ["needs-triage", "follow-up of #2", "3h"]);

  await section.locator('.node[data-id="1"] .tog').click();
  assert.equal(await section.locator('.node[data-id="2"]').count(), 0);
});

test("blocks show as chips and a red edge; Hide blocked and Show closed filter the tree", async () => {
  await stand.addProject(
    await stand.makeProject("sigma", [
      ticket("1", "Foundation"),
      { ...ticket("2", "Walls"), blockedBy: ["1", "4"] },
      ticket("3", "Free"),
      { ...ticket("4", "Old"), state: "closed" },
    ]),
  );
  const page = await browser.newPage();
  await page.goto(stand.daemon.url);
  const section = page.locator('section[data-project="sigma"]');
  await section.locator(".node").first().waitFor();

  assert.deepEqual(await ids(section.locator(".node")), ["1", "2", "3"]);
  const walls = section.locator('.node[data-id="2"]');
  assert.deepEqual(await walls.locator(".blocker").allTextContents(), ["⛔ #1"]);
  assert.equal(await walls.locator(".edge").count(), 1);
  assert.equal(await section.locator('.node[data-id="1"] .blocks').textContent(), "blocks #2");
  assert.equal(await section.locator('.node[data-id="3"] .edge').count(), 0);

  await page.locator("#hide-blocked").click();
  assert.deepEqual(await ids(section.locator(".node")), ["1", "3"]);
  await page.locator("#show-closed").click();
  assert.deepEqual(await ids(section.locator(".node")), ["1", "3", "4"]);
  await page.locator("#hide-blocked").click();
  assert.deepEqual(await ids(section.locator(".node")), ["1", "2", "3", "4"]);
});

test("Focus: my sessions dims every ticket without a session", async () => {
  await stand.addProject(await stand.makeProject("tau", [ticket("1", "Idle")]));
  const page = await browser.newPage();
  await page.goto(stand.daemon.url);
  const section = page.locator('section[data-project="tau"]');
  await section.locator(".node").first().waitFor();

  await page.locator("#focus").click();

  assert.deepEqual(await section.locator(".node").evaluateAll((nodes) => nodes.map((node) => node.classList.contains("dim"))), [true]);
});

test("a ticket with a session shows its sub-state, and Focus keeps only its parent chain bright", async () => {
  const path = await stand.makeProject("chi", []);
  await writeFile(
    join(path, ".workbay", "workflow.ts"),
    `import { defineWorkflow, memory } from "workbay";
export default defineWorkflow({
  source: memory([
    { id: "1", title: "Spec", labels: [] },
    { id: "2", title: "Part", labels: [], parent: "1" },
    { id: "3", title: "Worked", labels: [], parent: "2" },
    { id: "4", title: "Aside", labels: [], parent: "1" },
    { id: "5", title: "Loose", labels: [] },
  ]),
  stateOf: () => "needs-triage",
  transition: () => {},
  stages: { "needs-triage": { actions: { triage: { label: "Triage", kind: "pty", prompt: "Triage {{TICKET}}" }, note: { label: "Note", to: "ready" } } } },
});
`,
  );
  await stand.addProject(path);
  const page = await browser.newPage();
  await page.goto(stand.daemon.url);
  const section = page.locator('section[data-project="chi"]');
  await section.locator('.node[data-id="3"]').waitFor();

  await section.locator('.node[data-id="5"]').click();
  assert.deepEqual(await section.locator(".actbar button").allTextContents(), ["Triage", "Note"]);
  assert.equal(await section.locator(".actbar").evaluate((bar) => bar.getBoundingClientRect().height), 34);
  await section.locator('.node[data-id="5"]').click();

  assert.equal((await fetch(`${stand.daemon.url}/api/projects/chi/tickets/3/actions/triage`, { method: "POST" })).status, 201);
  await section.locator('.node[data-id="3"] .pill.substate').waitFor({ timeout: 3000 });
  assert.equal(await section.locator('.node[data-id="3"] .pill.substate').textContent(), "▶ session");
  assert.equal(await section.locator(".pill.substate").count(), 1);

  await page.locator("#focus").click();
  const dimmed = await section
    .locator(".node")
    .evaluateAll((nodes) => nodes.filter((node) => node.classList.contains("dim")).map((node) => (node as HTMLElement).dataset.id));
  assert.deepEqual(dimmed, ["4", "5"]);
  await page.close();
});

test("a parent cycle drops no ticket from the tree and does not hang Focus", async () => {
  const path = await stand.makeProject("loop", []);
  await writeFile(
    join(path, ".workbay", "workflow.ts"),
    `import { defineWorkflow, memory } from "workbay";
export default defineWorkflow({
  source: memory([
    { id: "1", title: "Self", labels: [], parent: "1" },
    { id: "2", title: "A", labels: [], parent: "3" },
    { id: "3", title: "B", labels: [], parent: "2" },
    { id: "4", title: "D", labels: [], parent: "2" },
  ]),
  stateOf: () => "needs-triage",
  transition: () => {},
  stages: { "needs-triage": { actions: { triage: { label: "Triage", kind: "pty", prompt: "Triage {{TICKET}}" } } } },
});
`,
  );
  await stand.addProject(path);
  const page = await browser.newPage();
  await page.goto(stand.daemon.url);
  const section = page.locator('section[data-project="loop"]');
  await section.locator('.node[data-id="4"]').waitFor();
  assert.deepEqual((await ids(section.locator(".node"))).sort(), ["1", "2", "3", "4"]);

  assert.equal((await fetch(`${stand.daemon.url}/api/projects/loop/tickets/2/actions/triage`, { method: "POST" })).status, 201);
  await section.locator('.node[data-id="2"] .pill.substate').waitFor({ timeout: 3000 });
  assert.deepEqual((await ids(section.locator(".node"))).sort(), ["1", "2", "3", "4"]);

  await page.locator("#focus").click();
  await section.locator('.node[data-id="2"]:not(.dim)').waitFor({ timeout: 3000 });
  assert.equal(await section.locator('.node[data-id="1"]').evaluate((node) => node.classList.contains("dim")), true);
  await page.close();
});

test("a collapsed ticket hides its grandchildren too", async () => {
  await stand.addProject(
    await stand.makeProject("psi", [ticket("1", "Root"), { ...ticket("2", "Child"), parent: "1" }, { ...ticket("3", "Grandchild"), parent: "2" }]),
  );
  const page = await browser.newPage();
  await page.goto(stand.daemon.url);
  const section = page.locator('section[data-project="psi"]');
  await section.locator('.node[data-id="3"]').waitFor();

  await section.locator('.node[data-id="1"] .tog').click();
  assert.deepEqual(await ids(section.locator(".node")), ["1"]);
  await page.close();
});

test("the action bar shows only under the selected card, and hover moves no row", async () => {
  await stand.addProject(
    await stand.makeProject("upsilon", [ticket("1", "First", ["stage:ready-for-agent"]), ticket("2", "Second"), ticket("3", "Third")]),
  );
  const page = await browser.newPage();
  await page.goto(stand.daemon.url);
  const section = page.locator('section[data-project="upsilon"]');
  await section.locator(".node").first().waitFor();
  // Hover may scroll the page, so the boxes are taken relative to the document.
  const boxes = () =>
    section.locator(".node").evaluateAll((nodes) =>
      nodes.map((node) => {
        const { left, top, width, height } = node.getBoundingClientRect();
        return [left + scrollX, top + scrollY, width, height];
      }),
    );
  const at = await boxes();

  for (const id of ["1", "2", "3"]) {
    await section.locator(`.node[data-id="${id}"]`).hover();
    assert.deepEqual(await boxes(), at);
  }
  assert.equal(await section.locator(".actbar").count(), 0);

  await section.locator('.node[data-id="1"]').click();
  assert.equal(await section.locator(".actbar").count(), 1);
  assert.equal(await section.locator('.node[data-id="1"] + .actbar').count(), 1);
  assert.equal(await section.locator(".actbar").evaluate((bar) => bar.getBoundingClientRect().height), 34);
  const selected = await boxes();
  for (const id of ["2", "3", "1"]) {
    await section.locator(`.node[data-id="${id}"]`).hover();
    assert.deepEqual(await boxes(), selected);
  }
});

test("the page shows the project and its tickets with their stage", async () => {
  await stand.addProject(await stand.makeProject("delta", [ticket("7", "Ship it", ["stage:ready-for-human"])]));
  const page = await browser.newPage();

  await page.goto(stand.daemon.url);

  const section = page.locator('section[data-project="delta"]');
  await section.locator(".node").first().waitFor();
  assert.equal(await section.locator("h2 .name").textContent(), "delta");
  assert.deepEqual(await rowText(section.locator(".node").first()), ["#7", "Ship it", "ready-for-human"]);
});

test("the page shows that a project's config is broken and runs its last good version", async () => {
  const path = await stand.makeProject("kappa", [ticket("1", "Keep going", ["stage:in-progress"])]);
  await stand.addProject(path);
  const page = await browser.newPage();
  await page.goto(stand.daemon.url);

  await writeFile(join(path, ".workbay", "workflow.ts"), "export default {{{ syntax");

  const section = page.locator('section[data-project="kappa"]');
  await section.locator(".config-error").waitFor();
  assert.match((await section.locator(".config-error").textContent()) ?? "", /^Config broken, running last good version: /);
  assert.deepEqual(await rowText(section.locator(".node").first()), ["#1", "Keep going", "in-progress"]);
});

test("a stage button moves the selected ticket and the tree shows its new stage without a reload", async () => {
  const path = await stand.makeProject("phi", []);
  await writeFile(
    join(path, ".workbay", "workflow.ts"),
    `import { defineWorkflow, memory } from "workbay";
export default defineWorkflow({
  source: memory([{ id: "1", title: "One", labels: ["stage:ready-for-agent"] }]),
  stateOf: (ticket) => ticket.labels[0].slice(6),
  transition: ({ ticket, source, to }) => source.setLabels(ticket.id, ["stage:" + to]),
  stages: { "ready-for-agent": { actions: { start: { label: "Start", to: "in-progress" } } } },
});
`,
  );
  await stand.addProject(path);
  const page = await browser.newPage();
  await page.goto(stand.daemon.url);
  const section = page.locator('section[data-project="phi"]');
  await section.locator('.node[data-id="1"]').click();

  await section.locator('.actbar button[data-action="start"]').click();

  await section.locator('.node[data-id="1"] .stage', { hasText: "in-progress" }).waitFor({ timeout: 3000 });
  await page.close();
});

test("the header shows the plugins' meters and badges", async () => {
  const path = await stand.makeProject("header", [ticket("1", "One")]);
  await writeFile(
    join(path, ".workbay", "workflow.ts"),
    `import { defineWorkflow, memory } from "workbay";
export default defineWorkflow({
  source: memory(() => []),
  stateOf: () => "needs-triage",
  plugins: [{ name: "gauge", header: () => [{ kind: "meter", label: "quota", percent: 80, warn: 70, stop: 90 }, { kind: "badge", text: "pilot on", level: "ok" }] }],
});
`,
  );
  await stand.addProject(path);
  const page = await browser.newPage();
  await page.goto(stand.daemon.url);
  const meter = page.locator('#header .meter[data-plugin="gauge"]');
  await meter.waitFor();
  assert.equal(await meter.textContent(), "quota80%");
  assert.match(String(await meter.getAttribute("class")), /\bwarn\b/);
  assert.equal(await page.locator('#header .badge.ok[data-plugin="gauge"]').textContent(), "pilot on");
});

test("the project bar starts and stops the executor; a failed preflight shows why", async () => {
  const path = await stand.makeProject("exec", [ticket("1", "One")]);
  await writeFile(
    join(path, ".workbay", "workflow.ts"),
    `import { defineWorkflow, memory } from "workbay";
export default defineWorkflow({
  source: memory(() => []),
  stateOf: () => "ready",
  executor: { ready: "ready" },
});
`,
  );
  await stand.addProject(path);
  const page = await browser.newPage();
  await page.goto(stand.daemon.url);
  const section = page.locator('section[data-project="exec"]');
  assert.equal(await section.locator(".executor-status").textContent(), "executor: stopped");
  assert.ok(await section.locator(".executor-soft").isDisabled());
  assert.ok(await section.locator(".executor-hard").isDisabled());
  await section.locator(".executor-start").click();
  await section.locator(".preflight li", { hasText: "not a git repository" }).waitFor({ timeout: 3000 });
  assert.equal(await section.locator(".executor-status").textContent(), "executor: stopped");
  await page.close();
});

test("the Inbox tab lists items by project with their ticket; a click on a ticket's item selects it in the tree", async () => {
  await stand.addProject(
    await stand.makeProject("rho", [ticket("1", "Root"), { ...ticket("2", "Leftover"), body: "Follow-up of #1." }]),
  );
  const page = await browser.newPage();
  await page.goto(stand.daemon.url);
  const item = page.locator('#inbox section[data-inbox="rho"] .item');
  await item.waitFor();
  assert.equal(await page.locator("#inbox-tab").textContent(), "Inbox");
  assert.deepEqual(await item.locator("div").allTextContents(), ["#2 Leftover", "follow-up · follow-up of #1"]);

  await item.click();
  await page.locator('section[data-project="rho"] .node.sel[data-id="2"]').waitFor();
});

test("the Inbox tab dismisses a failure or a follow-up without opening or selecting its ticket", async () => {
  const path = await stand.makeProject("inbx", [ticket("1", "Broken"), { ...ticket("2", "Leftover"), body: "Follow-up of #1." }, ticket("3", "Chat")]);
  const store = new RunStore(path);
  store.start({ id: "r1", project: "inbx", ticket: "1", role: "implementer", status: "running", startedAt: new Date().toISOString() });
  store.update("r1", { status: "failed", ended_at: new Date().toISOString(), error: "boom" });
  store.close();
  await writeFile(
    join(path, ".workbay", "workflow.ts"),
    `import { readFileSync } from "node:fs";
import { defineWorkflow, memory } from "workbay";
export default defineWorkflow({
  source: memory(() => JSON.parse(readFileSync(new URL("./tickets.json", import.meta.url), "utf8"))),
  stateOf: () => "needs-triage",
  stages: { "needs-triage": { actions: { triage: { label: "Triage", kind: "pty" } } } },
});
`,
  );
  await stand.addProject(path);
  const page = await browser.newPage();
  await page.goto(stand.daemon.url);
  const section = page.locator('#inbox section[data-inbox="inbx"]');
  await section.locator(".item.follow-up").waitFor();
  await page.locator('section[data-project="inbx"] .node[data-id="3"]').waitFor();
  const started = await fetch(`${stand.daemon.url}/api/projects/inbx/tickets/3/actions/triage`, { method: "POST" });
  assert.equal(started.status, 201, await started.clone().text());
  const session = (await started.json()) as { id: string };
  await fetch(`${stand.daemon.url}/api/hooks`, { method: "POST", body: JSON.stringify({ session_id: session.id, hook_event_name: "Stop" }) });
  await section.locator(".item.waiting").waitFor();
  assert.equal(await section.locator(".item.waiting + .dismiss").count(), 0);

  await section.locator(".item.failure + .dismiss").click();
  await section.locator(".item.failure").waitFor({ state: "detached" });
  await section.locator(".item.follow-up + .dismiss").click();
  await section.locator(".item.follow-up").waitFor({ state: "detached" });
  assert.equal(await page.locator('section[data-project="inbx"] .node.sel').count(), 0);
  assert.equal(page.context().pages().length, 1);
  await page.close();
});
