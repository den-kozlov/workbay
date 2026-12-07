import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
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

test("the page shows the project and its tickets with their stage", async () => {
  await stand.addProject(await stand.makeProject("delta", [ticket("7", "Ship it", ["stage:ready-for-human"])]));
  const page = await browser.newPage();

  await page.goto(stand.daemon.url);

  const section = page.locator('section[data-project="delta"]');
  await section.locator(".ticket").first().waitFor();
  assert.equal(await section.locator("h2").textContent(), "delta");
  assert.deepEqual(await section.locator(".ticket span").allTextContents(), ["#7", "Ship it", "ready-for-human"]);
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
  assert.deepEqual(await section.locator(".ticket span").allTextContents(), ["#1", "Keep going", "in-progress"]);
});
