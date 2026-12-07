// Where a run happens (D8, W21): the provider makes an environment for a
// ticket; the first provider is a plain git worktree outside the repo.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentOutcome } from "./agent-runner.ts";
import { verificationReportOf, type ReportItem } from "./verification.ts";

const execFileAsync = promisify(execFile);

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Artifacts {
  /** The branch's diff against the commit the environment was made from. */
  diff: string;
  /** Subjects of the commits made on the branch during the run, oldest first. */
  commits: string[];
  outcome: AgentOutcome;
  /** The agent's `<verification-report>`, when it gave a readable one. */
  verificationReport?: ReportItem[];
}

export interface Env {
  path: string;
  branch: string;
  exec(command: string): Promise<ExecResult>;
  /** An interactive shell in the environment. */
  attach(): ChildProcess;
  collect(outcome: AgentOutcome): Promise<Artifacts>;
  destroy(): Promise<void>;
}

export interface SandboxProvider {
  /** Makes (or reopens) the ticket's environment and runs `prepare` in it. */
  create(ticket: { project: string; repo: string; id: string; prepare: string[] }): Promise<Env>;
  /** Removes the ticket's environment, if any, and its branch. */
  remove(ticket: { project: string; repo: string; id: string }): Promise<void>;
}

export function branchOf(ticket: string): string {
  return `workbay/ticket-${ticket}`;
}

function exec(cwd: string, command: string): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/** Worktrees in `<root>/<project>/<ticket>` on the ticket's own branch; the branch outlives the worktree. */
export function worktreeProvider(root: string): SandboxProvider {
  return {
    async create({ project, repo, id, prepare }) {
      const path = join(root, project, id);
      const branch = branchOf(id);
      const git = (...args: string[]) => execFileAsync("git", args, { cwd: repo });
      const exists = await access(path).then(() => true, () => false);
      if (!exists) {
        await mkdir(join(root, project), { recursive: true });
        const branchExists = await git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).then(() => true, () => false);
        if (branchExists) await git("worktree", "add", path, branch);
        else await git("worktree", "add", "-b", branch, path);
      }
      const base = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: path })).stdout.trim();
      for (const command of prepare) {
        const result = await exec(path, command);
        if (result.code !== 0) throw new Error(`prepare "${command}" failed with code ${result.code}: ${result.stderr.trim()}`);
      }
      return {
        path,
        branch,
        exec: (command) => exec(path, command),
        attach: () => spawn(process.env.SHELL ?? "sh", ["-i"], { cwd: path }),
        async collect(outcome) {
          const diff = (await execFileAsync("git", ["diff", base, "HEAD"], { cwd: path })).stdout;
          const log = (await execFileAsync("git", ["log", "--reverse", "--format=%s", `${base}..HEAD`], { cwd: path })).stdout;
          const verificationReport = verificationReportOf(outcome.output);
          return { diff, commits: log.split("\n").filter((line) => line !== ""), outcome, ...(verificationReport === undefined ? {} : { verificationReport }) };
        },
        async destroy() {
          await git("worktree", "remove", "--force", path);
        },
      };
    },
    async remove({ project, repo, id }) {
      const path = join(root, project, id);
      const git = (...args: string[]) => execFileAsync("git", args, { cwd: repo });
      if (await access(path).then(() => true, () => false)) await git("worktree", "remove", "--force", path);
      const branch = branchOf(id);
      const branchExists = await git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).then(() => true, () => false);
      if (branchExists) await git("branch", "-D", branch);
    },
  };
}
