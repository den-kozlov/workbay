// Autonomy limits (D9): an agent with bypassed permissions stays in its worktree,
// and a run that looks risky is flagged for the operator. One set of rules, two
// deliveries: SDK callbacks for AFK runs, HTTP hooks for HITL sessions.
import type { HookCallbackMatcher, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";

/** What a `PreToolUse` hook gets, in Claude Code's own field names. */
export interface ToolUse {
  tool_name: string;
  tool_input: unknown;
  /** Where the agent's shell stands; relative paths resolve from here. */
  cwd?: string;
}

const fileTools: Record<string, string> = { Write: "file_path", Edit: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path" };
/** Commands whose path arguments they write, move or delete. */
const writingCommands = new Set(["rm", "rmdir", "mv", "cp", "tee", "mkdir", "touch", "chmod", "chown", "ln", "install", "rsync", "truncate"]);
/** Places outside the worktree a command may still write to. */
const scratch = ["/dev/", resolve(tmpdir()) + sep, "/tmp/", "/private/tmp/", "/private/var/folders/"];

/** Why the tool use leaves the worktree `root`, or undefined when it stays inside. */
export function outsideWorktree(use: ToolUse, root: string): string | undefined {
  const cwd = use.cwd ?? root;
  const input = (typeof use.tool_input === "object" && use.tool_input !== null ? use.tool_input : {}) as Record<string, unknown>;
  const field = fileTools[use.tool_name];
  if (field !== undefined) {
    const path = input[field];
    if (typeof path === "string" && !inside(resolvePath(path, cwd), root)) return `${use.tool_name} of ${path} is outside the worktree ${root}`;
    return undefined;
  }
  if (use.tool_name === "Bash" && typeof input.command === "string") return commandOutside(input.command, cwd, root);
  return undefined;
}

function commandOutside(command: string, cwd: string, root: string): string | undefined {
  const denied = (path: string, what: string) => `${what} ${path} is outside the worktree ${root}; work only inside it`;
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const words = segment.trim().split(/\s+/).filter((word) => word !== "").map((word) => word.replace(/^["']|["']$/g, ""));
    for (const [at, word] of words.entries()) {
      const redirect = /^\d?>>?(.*)$/.exec(word);
      if (redirect === null) continue;
      const target = redirect[1] !== "" ? redirect[1]! : words[at + 1];
      if (target !== undefined && !target.startsWith("&") && !writable(resolvePath(target, cwd), root)) return denied(target, "writing to");
    }
    const [name, ...args] = words.filter((word) => !/^\d?>>?/.test(word));
    if (name === undefined) continue;
    const paths = args.filter((arg) => !arg.startsWith("-"));
    if (name === "cd" && paths[0] !== undefined && !inside(resolvePath(paths[0], cwd), root)) return denied(paths[0], "cd to");
    if (name === "git") {
      const dir = args[args.indexOf("-C") + 1];
      if (args.includes("-C") && dir !== undefined && !inside(resolvePath(dir, cwd), root)) return denied(dir, "git -C");
    }
    if (writingCommands.has(name)) {
      const outside = paths.find((path) => !writable(resolvePath(path, cwd), root));
      if (outside !== undefined) return denied(outside, name);
    }
  }
  return undefined;
}

function resolvePath(path: string, cwd: string): string {
  if (path === "~" || path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

function inside(path: string, root: string): boolean {
  const base = resolve(root);
  return path === base || path.startsWith(base + sep);
}

function writable(path: string, root: string): boolean {
  return inside(path, root) || scratch.some((prefix) => path.startsWith(prefix));
}

/** The hook's answer in Claude Code's JSON: a deny with the reason, or nothing to let the tool run. */
export function preToolUseDecision(use: ToolUse, root: string): HookJSONOutput {
  const reason = outsideWorktree(use, root);
  if (reason === undefined) return {};
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

/** The rules as Agent SDK callbacks, for an AFK run in the worktree `root`. */
export function sdkHooks(root: string): { PreToolUse: HookCallbackMatcher[] } {
  return {
    PreToolUse: [
      {
        hooks: [
          async (input) => (input.hook_event_name === "PreToolUse" ? preToolUseDecision({ tool_name: input.tool_name, tool_input: input.tool_input, cwd: input.cwd }, root) : {}),
        ],
      },
    ],
  };
}

export const testsChangedFlag = "tests changed in a fix run";

/** The size of a change at which the agent asks first and the run is flagged; the workflow's `executor.largeChange` overrides it. */
export const defaultLargeChange = 500;

/** Fix runs of a ticket after which it goes to the inbox instead of another run. */
export const maxFixRuns = 3;

function isTestFile(path: string): boolean {
  return /(^|\/)(test|tests|__tests__|spec)\//.test(path) || /\.(test|spec)\.[^/]+$/.test(path);
}

/** The flags of a run by its diff: test files touched by a fix run, and more changed lines than `largeChange`. */
export function riskFlags(diff: string, { fixRun, largeChange }: { fixRun: boolean; largeChange: number }): string[] {
  const flags: string[] = [];
  const files = [...diff.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)].flatMap((match) => [match[1]!, match[2]!]);
  if (fixRun && files.some(isTestFile)) flags.push(testsChangedFlag);
  const changed = diff.split("\n").filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---) /.test(line)).length;
  if (changed > largeChange) flags.push(`large change: ${changed} lines changed, over ${largeChange}`);
  return flags;
}

/** The part of every implementer brief that says when to stop and ask. */
export function autonomyBrief(largeChange: number): string {
  return `## When to stop and ask

Ask the operator with \`workbay task needs-human\` and end the run with <promise>NEEDS-HUMAN</promise>, without guessing, when:
- the brief contradicts itself;
- the work needs code outside the ticket's scope;
- the next step is irreversible (deleting data, a migration, a push, a deploy, anything outside this worktree);
- the change would grow over ${largeChange} changed lines.
Work only inside this worktree: writes and commands outside it are denied.`;
}
