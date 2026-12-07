import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { makeHome, makeProject, ticket } from "./stand.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const run = promisify(execFile);

function workbay(home: string, ...args: string[]) {
  return run(process.execPath, ["--import", "tsx", cli, ...args], { env: { ...process.env, WORKBAY_HOME: home } });
}

test("project add records the project and project list shows it", async () => {
  const home = await makeHome();
  const path = await makeProject("gamma", [ticket("1", "One")]);

  await workbay(home, "project", "add", path);
  const { stdout } = await workbay(home, "project", "list");

  assert.equal(stdout, `gamma\t${path}\n`);
});

test("a second workbay daemon reports that the daemon already runs", async () => {
  const home = await makeHome();
  const daemon = spawn(process.execPath, ["--import", "tsx", cli, "daemon", "--port", "0"], {
    env: { ...process.env, WORKBAY_HOME: home },
  });
  try {
    const [line] = (await once(daemon.stdout, "data")) as [Buffer];
    assert.match(String(line), /listening at http:\/\/127\.0\.0\.1:\d+/);

    const second = await workbay(home, "daemon", "--port", "0").then(
      () => assert.fail("the second daemon started"),
      (error: { code: number; stderr: string }) => error,
    );

    assert.equal(second.code, 1);
    assert.match(second.stderr, /already running/);
  } finally {
    daemon.kill();
  }
});
