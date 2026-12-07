import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { verificationRule, withVerificationRule } from "../src/init.ts";
import { startStand, type Stand } from "./stand.ts";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function workbayInit(project: string, ...args: string[]) {
  return exec(process.execPath, ["--import", "tsx", cli, "init", project, ...args]);
}

async function repo(remote?: string): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "workbay-init-")), "app");
  await mkdir(path);
  await exec("git", ["init", "-q"], { cwd: path });
  if (remote !== undefined) await exec("git", ["remote", "add", "origin", remote], { cwd: path });
  return path;
}

type View = { name: string; error?: string; configError?: string; stages: Record<string, unknown> };

let stand: Stand;
const path = process.env.PATH;
before(async () => {
  // A gh that knows no issues, so the default template's github source polls without the network.
  const bin = await mkdtemp(join(tmpdir(), "workbay-gh-"));
  await writeFile(join(bin, "gh"), "#!/bin/sh\necho '[]'\n");
  await chmod(join(bin, "gh"), 0o755);
  process.env.PATH = `${bin}${delimiter}${path}`;
  stand = await startStand();
});
after(async () => {
  process.env.PATH = path;
  await stand.daemon.close();
});

async function loaded(project: string): Promise<View | undefined> {
  await stand.addProject(project);
  const deadline = Date.now() + 5000;
  for (;;) {
    const view = ((await stand.projects()) as View[]).find((p) => p.name === "app");
    if (Object.keys(view?.stages ?? {}).length > 0 || Date.now() > deadline) return view;
    await sleep(50);
  }
}

test("init in a repo writes a workflow from the default template that the daemon loads", async () => {
  const project = await repo("git@github.com:acme/app.git");

  const { stdout } = await workbayInit(project);

  assert.match(stdout, /wrote \.workbay\/workflow\.ts/);
  const workflow = await readFile(join(project, ".workbay", "workflow.ts"), "utf8");
  assert.match(workflow, /github\(\{ repo: "acme\/app" \}\)/);
  assert.equal(await readFile(join(project, ".workbay", ".gitignore"), "utf8"), "state/\nnode_modules/\n");
  const pkg = JSON.parse(await readFile(join(project, ".workbay", "package.json"), "utf8"));
  assert.match(pkg.devDependencies.workbay, /^file:/);
  const tsconfig = JSON.parse(await readFile(join(project, ".workbay", "tsconfig.json"), "utf8"));
  assert.match(tsconfig.compilerOptions.paths.workbay[0], /src\/index\.ts$/);

  const view = await loaded(project);
  assert.equal(view?.error, undefined);
  assert.equal(view?.configError, undefined);
  assert.deepEqual(Object.keys(view?.stages ?? {}), [
    "needs-triage",
    "wayfinder:map",
    "ready-for-agent",
    "in-progress",
    "ready-for-human",
    "done",
  ]);
});

test("init --template local-md writes a workflow without GitHub", async () => {
  const project = await repo();
  await workbayInit(project, "--template", "local-md");
  assert.match(await readFile(join(project, ".workbay", "workflow.ts"), "utf8"), /localMd\(/);
});

test("init does not overwrite .workbay/ without --force", async () => {
  const project = await repo();
  await workbayInit(project, "--repo", "acme/app");
  await writeFile(join(project, ".workbay", "workflow.ts"), "mine");

  const refused = await workbayInit(project, "--repo", "acme/app").then(
    () => assert.fail("init overwrote .workbay/"),
    (error: { code: number; stderr: string }) => error,
  );
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /--force/);
  assert.equal(await readFile(join(project, ".workbay", "workflow.ts"), "utf8"), "mine");

  await workbayInit(project, "--repo", "acme/app", "--force");
  assert.match(await readFile(join(project, ".workbay", "workflow.ts"), "utf8"), /defineWorkflow/);
});

test("init without a GitHub remote or --repo asks for --repo", async () => {
  const project = await repo();
  const failed = await workbayInit(project).then(
    () => assert.fail("init wrote a workflow with no GitHub repository"),
    (error: { stderr: string }) => error,
  );
  assert.match(failed.stderr, /--repo/);
});

test("init adds the Verification rule to the Agent skills block of CLAUDE.md once", async () => {
  const project = await repo();
  await writeFile(join(project, "CLAUDE.md"), "# App\n\n## Agent skills\n\n- Use /triage.\n\n## Other\n\nText.\n");
  await workbayInit(project, "--repo", "acme/app");
  assert.equal(
    await readFile(join(project, "CLAUDE.md"), "utf8"),
    `# App\n\n## Agent skills\n\n- Use /triage.\n${verificationRule}\n\n## Other\n\nText.\n`,
  );
});

test("the Verification rule makes an Agent skills block when CLAUDE.md has none, and is added once", () => {
  assert.equal(withVerificationRule(""), `## Agent skills\n\n${verificationRule}\n`);
  const once = withVerificationRule("# App\n");
  assert.equal(once, `# App\n\n## Agent skills\n\n${verificationRule}\n`);
  assert.equal(withVerificationRule(once), once);
});

test("init leaves an unreadable CLAUDE.md as it is", async () => {
  const project = await repo();
  const claudeMd = join(project, "CLAUDE.md");
  await writeFile(claudeMd, "# App\n");
  await chmod(claudeMd, 0o200);
  const failed = await workbayInit(project, "--repo", "acme/app").then(
    () => assert.fail("init went on past an unreadable CLAUDE.md"),
    (error: { code: number }) => error,
  );
  assert.equal(failed.code, 1);
  await chmod(claudeMd, 0o600);
  assert.equal(await readFile(claudeMd, "utf8"), "# App\n");
});
