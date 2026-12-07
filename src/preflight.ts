// The checks before the executor starts: each finds a problem that would
// otherwise break the run halfway, and says what to do about it.
import { execFile } from "node:child_process";
import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { RunConfig } from "./workflow.ts";

const execFileAsync = promisify(execFile);

/** A path inside the repo's git directory, where the lock and the merge state live. */
async function gitPath(repo: string, name: string): Promise<string> {
  const path = (await execFileAsync("git", ["rev-parse", "--git-path", name], { cwd: repo })).stdout.trim();
  return isAbsolute(path) ? path : join(repo, path);
}

const exists = (path: string) => readFile(path).then(() => true, (error: NodeJS.ErrnoException) => error.code === "EISDIR");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const lockName = "workbay-executor.lock";

/** The pid of a live process holding the repo's executor lock, or undefined: a lock left by a dead process does not count. */
async function lockHolder(repo: string): Promise<number | undefined> {
  const text = await readFile(await gitPath(repo, lockName), "utf8").catch(() => undefined);
  const pid = Number(text);
  return text !== undefined && Number.isInteger(pid) && alive(pid) ? pid : undefined;
}

/** Takes the repo's executor lock for this process; the release removes it. */
export async function takeLock(repo: string): Promise<() => Promise<void>> {
  const path = await gitPath(repo, lockName);
  await writeFile(path, String(process.pid));
  return () => unlink(path).catch(() => undefined);
}

/** The labels a `docs/agents/triage-labels.md` names in backticks. */
export function labelsOf(markdown: string): Set<string> {
  return new Set([...markdown.matchAll(/`([^`\s]+)`/g)].map((match) => match[1]!));
}

/** The problems that keep the executor from starting; none means it may start. */
export async function preflight(repo: string, config: RunConfig, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const problems: string[] = [];
  const status = await execFileAsync("git", ["status", "--porcelain"], { cwd: repo }).then(
    ({ stdout }) => stdout,
    (error: Error) => error,
  );
  if (status instanceof Error) return [`${repo} is not a git repository: ${status.message}`];
  if (status !== "") problems.push(`the working tree is not clean: commit or stash first\n${status.trimEnd()}`);

  if (!env.CLAUDE_CODE_OAUTH_TOKEN && !env.ANTHROPIC_API_KEY) problems.push("no Claude token: set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY");

  const gh = await execFileAsync("gh", ["auth", "status"], { env }).then(() => undefined, (error: Error & { stderr?: string }) => error.stderr?.trim() || error.message);
  if (gh !== undefined) problems.push(`gh is not logged in: run gh auth login (${gh})`);

  const holder = await lockHolder(repo);
  if (holder !== undefined) problems.push(`another run holds the lock: process ${holder}`);

  for (const [name, what] of [["MERGE_HEAD", "a merge"], ["rebase-merge", "a rebase"], ["rebase-apply", "a rebase"], ["CHERRY_PICK_HEAD", "a cherry-pick"]] as const) {
    if (await exists(await gitPath(repo, name))) {
      problems.push(`${what} is in progress: finish or abort it first`);
      break;
    }
  }

  const docs = join(repo, "docs", "agents");
  const files = await readdir(docs).catch(() => []);
  if (!files.some((file) => file.endsWith(".md"))) problems.push("docs/agents/*.md is missing: the agents read the project's conventions there");

  const triage = await readFile(join(docs, "triage-labels.md"), "utf8").catch(() => undefined);
  const ready = config.executor?.ready;
  if (triage === undefined) problems.push("docs/agents/triage-labels.md is missing");
  else if (ready !== undefined && !labelsOf(triage).has(ready)) {
    problems.push(`docs/agents/triage-labels.md does not name the executor's ready label \`${ready}\`: triage would mark tickets the executor never takes`);
  }
  return problems;
}
