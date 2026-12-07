import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright";
import { startDaemon, type Daemon } from "../src/daemon.ts";
import type { AgentAdapter, Pty, SessionView } from "../src/sessions.ts";
import type { TicketInput } from "../src/sources/memory.ts";
import { makeHome, makeProject, setTickets, ticket } from "./stand.ts";

const quietPty: Pty = { write() {}, resize() {}, onData() {}, onExit() {}, kill() {} };
const adapter: AgentAdapter = { spawn: () => quietPty };

// A fake tracker on tickets.json: the test edits the file, and the workflow's writes land in it too.
const workflowSource = `import { readFileSync, writeFileSync } from "node:fs";
import { defineWorkflow, memory } from "workbay";
const file = new URL("./tickets.json", import.meta.url);
const read = () => JSON.parse(readFileSync(file, "utf8"));
const change = (id, edit) => writeFileSync(file, JSON.stringify(read().map((ticket) => (ticket.id === id ? edit(ticket) : ticket))));
const tracker = memory(read);
export default defineWorkflow({
  source: {
    ...tracker,
    setLabels: async (id, labels) => change(id, (ticket) => ({ ...ticket, labels })),
    comment: async (id, body) => change(id, (ticket) => ({ ...ticket, comments: [...(ticket.comments ?? []), { author: "workbay", body, createdAt: "2026-12-07T00:00:00Z" }] })),
  },
  stateOf: (ticket) => ticket.labels.find((label) => label.startsWith("stage:"))?.slice(6) ?? "needs-triage",
  transition: ({ ticket, source, to }) => source.setLabels(ticket.id, [...ticket.labels.filter((label) => !label.startsWith("stage:")), "stage:" + to]),
  stages: {
    "in-progress": { actions: { pair: { label: "Pair", kind: "pty", prompt: "Work on {{TICKET}}" }, review: { label: "To review", to: "ready-for-human" } } },
    "ready-for-human": { actions: { back: { label: "Back", to: "in-progress" } } },
  },
});
`;

const tickets: TicketInput[] = [
  ticket("1", "Map", ["wayfinder:map"]),
  { ...ticket("2", "Spec", ["prd"]), parent: "1" },
  { ...ticket("3", "Slice", ["stage:in-progress", "ui"]), parent: "2", body: "Build the slice.", blockedBy: ["4"] },
  ticket("4", "Foundation"),
  { ...ticket("5", "Later"), blockedBy: ["3"] },
];

let daemon: Daemon;
let browser: Browser;
let repo: string;
let session: SessionView;
before(async () => {
  repo = await makeProject("kappa", tickets);
  await writeFile(join(repo, ".workbay", "workflow.ts"), workflowSource);
  daemon = await startDaemon({ home: await makeHome(), pollMs: 50, adapter });
  await fetch(`${daemon.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: repo }) });
  session = (await (await fetch(`${daemon.url}/api/projects/kappa/tickets/3/actions/pair`, { method: "POST" })).json()) as SessionView;
  browser = await chromium.launch();
});
after(async () => {
  await browser.close();
  await daemon.close();
});

test("the panel shows the ticket, its relations, the parent chain and what the session is doing", async () => {
  await fetch(`${daemon.url}/api/hooks`, { method: "POST", body: JSON.stringify({ session_id: session.id, hook_event_name: "Stop", last_assistant_message: "Tests pass." }) });
  const page = await browser.newPage();
  await page.goto(`${daemon.url}${session.url}`);
  const panel = page.locator("#context");
  await panel.locator(".title").filter({ hasText: "Slice" }).waitFor();
  assert.equal(await panel.locator(".stage").first().textContent(), "in-progress");
  assert.deepEqual(await panel.locator(".labels .pill").allTextContents(), ["ui"]);
  assert.equal(await panel.locator(".body").textContent(), "Build the slice.");
  assert.deepEqual(await panel.locator(".chain .link").allTextContents(), ["#1 Map", "#2 Spec"]);
  assert.deepEqual(await panel.locator(".blocked-by .link").allTextContents(), ["#4 Foundation"]);
  assert.deepEqual(await panel.locator(".blocking .link").allTextContents(), ["#5 Later"]);
  await page.waitForFunction(() => document.querySelector("#context .doing")?.textContent?.includes("Tests pass."));
  const doing = await panel.locator(".doing").textContent();
  assert.match(doing ?? "", /in-progress · pair: Slice · Tests pass\./);
  await page.close();
});

test("a new comment in the tracker appears in the panel; a stage button and the comment field work from it", async () => {
  const page = await browser.newPage();
  await page.goto(`${daemon.url}${session.url}`);
  const panel = page.locator("#context");
  await panel.locator(".title").waitFor();
  assert.equal(await panel.locator(".comment").count(), 0);

  const current = JSON.parse(await readFile(join(repo, ".workbay", "tickets.json"), "utf8")) as TicketInput[];
  await setTickets(repo, current.map((one) => (one.id === "3" ? { ...one, comments: [{ author: "ann", body: "Looks good", createdAt: "2026-12-07T00:00:00Z" }] } : one)));
  await panel.locator(".comment").filter({ hasText: "Looks good" }).waitFor();

  await panel.locator('button.action[data-action="review"]').click();
  await page.waitForFunction(() => document.querySelector("#context .stage")?.textContent === "ready-for-human");
  assert.deepEqual(await panel.locator("button.action").allTextContents(), ["Back"]);

  await panel.locator("textarea").fill("From the panel");
  await panel.locator("button.send").click();
  await panel.locator(".comment").filter({ hasText: "From the panel" }).waitFor();
  await page.close();
});

test("the comment field keeps its focus and text while events redraw the panel", async () => {
  const page = await browser.newPage();
  await page.goto(`${daemon.url}${session.url}`);
  const panel = page.locator("#context");
  await panel.locator(".title").waitFor();
  const field = panel.locator("textarea");
  await field.click();
  const hook = (body: object) => fetch(`${daemon.url}/api/hooks`, { method: "POST", body: JSON.stringify({ session_id: session.id, ...body }) });
  for (const word of ["one", "two", "three"]) {
    await page.keyboard.type(word + " ");
    // Each hook of this session redraws the panel.
    await hook({ hook_event_name: "UserPromptSubmit" });
    await hook({ hook_event_name: "Stop", last_assistant_message: word });
    await page.waitForFunction((text) => document.querySelector("#context .doing")?.textContent?.endsWith(text), word);
  }
  await page.keyboard.type("!");
  assert.equal(await field.inputValue(), "one two three !");
  assert.ok(await field.evaluate((node) => document.activeElement === node));
  await page.close();
});
