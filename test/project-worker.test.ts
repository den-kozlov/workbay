import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ProjectWorker } from "../src/project-worker.ts";
import { makeProject } from "./stand.ts";

/** A worker whose workflow closes the IPC channel once loaded, then runs `then`. */
async function workerThatDisconnects(name: string, then: string): Promise<ProjectWorker> {
  const path = await makeProject(name, []);
  await writeFile(
    join(path, ".workbay", "workflow.ts"),
    `import { defineWorkflow, memory } from "workbay";
export default defineWorkflow({ source: memory([]), stateOf: () => "none" });
setTimeout(() => { process.disconnect(); ${then} }, 50);
`,
  );
  const worker = new ProjectWorker(path);
  await worker.loaded();
  await sleep(300);
  return worker;
}

test("a call sent while the worker is exiting rejects with the exit code, not the send error", async () => {
  const worker = await workerThatDisconnects("dying", "setTimeout(() => process.exit(3), 500);");

  await assert.rejects(worker.listTickets(), /workflow worker exited with code 3/);
});

test("a call whose send fails to a worker that never exits rejects with the send error", async () => {
  const worker = await workerThatDisconnects("lingering", "setInterval(() => {}, 1000);");

  try {
    await assert.rejects(worker.listTickets(), { code: "ERR_IPC_CHANNEL_CLOSED" });
  } finally {
    worker.stop();
  }
});
