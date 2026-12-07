import assert from "node:assert/strict";
import { homedir } from "node:os";
import { test } from "node:test";
import { outsideWorktree, preToolUseDecision, riskFlags, sdkHooks, testsChangedFlag } from "../src/autonomy.ts";

const root = "/work/trees/sigma/7";
const use = (tool_name: string, tool_input: unknown, cwd = root) => outsideWorktree({ tool_name, tool_input, cwd }, root);

test("file tools may write inside the worktree only", () => {
  assert.equal(use("Write", { file_path: `${root}/src/a.ts`, content: "" }), undefined);
  assert.equal(use("Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" }), undefined);
  assert.match(use("Edit", { file_path: "/work/trees/sigma/8/src/a.ts" }) ?? "", /Edit of \/work\/trees\/sigma\/8\/src\/a\.ts is outside the worktree/);
  assert.match(use("Write", { file_path: "../8/a.ts" }) ?? "", /outside the worktree/);
  assert.match(use("MultiEdit", { file_path: `${homedir()}/.bashrc` }) ?? "", /outside/);
  assert.match(use("NotebookEdit", { notebook_path: "/etc/n.ipynb" }) ?? "", /outside/);
  assert.equal(use("Read", { file_path: "/etc/hosts" }), undefined);
});

test("commands may not leave the worktree or write outside it", () => {
  assert.equal(use("Bash", { command: "npm test && git commit -am 'x' > /dev/null" }), undefined);
  assert.equal(use("Bash", { command: "cd src && rm -rf build" }), undefined);
  assert.equal(use("Bash", { command: "cat /etc/hosts | grep local" }), undefined);
  assert.equal(use("Bash", { command: "mkdir -p /tmp/scratch && echo hi > /tmp/scratch/a" }), undefined);
  assert.match(use("Bash", { command: "cd /work/trees/sigma && ls" }) ?? "", /cd to \/work\/trees\/sigma is outside/);
  assert.match(use("Bash", { command: "rm -rf ~/projects" }) ?? "", /rm ~\/projects is outside/);
  assert.match(use("Bash", { command: "echo x >> ../8/notes.md" }) ?? "", /writing to \.\.\/8\/notes\.md is outside/);
  assert.match(use("Bash", { command: "git -C /work/repo push" }) ?? "", /git -C \/work\/repo is outside/);
  assert.match(use("Bash", { command: "cp a.txt /usr/local/bin/" }) ?? "", /cp \/usr\/local\/bin\/ is outside/);
  assert.match(use("Bash", { command: "ls" }, "/work/repo") ?? "", /^$/);
});

test("the decision denies with the reason in Claude Code's hook output", async () => {
  assert.deepEqual(preToolUseDecision({ tool_name: "Write", tool_input: { file_path: "/etc/x" } }, root), {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Write of /etc/x is outside the worktree ${root}` },
  });
  const [callback] = sdkHooks(root).PreToolUse[0]!.hooks;
  const input = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm -rf /" }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: root } as const;
  const output = await callback!(input, "t", { signal: new AbortController().signal });
  assert.equal((output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision, "deny");
});

const diffOf = (file: string, lines: number) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1,${lines} @@\n${"+x\n".repeat(lines)}`;

test("a fix run that changes tests and a change over the threshold are flagged", () => {
  assert.deepEqual(riskFlags(diffOf("test/a.test.ts", 3), { fixRun: true, largeChange: 10 }), [testsChangedFlag]);
  assert.deepEqual(riskFlags(diffOf("test/a.test.ts", 3), { fixRun: false, largeChange: 10 }), []);
  assert.deepEqual(riskFlags(diffOf("src/a.ts", 3), { fixRun: true, largeChange: 10 }), []);
  assert.deepEqual(riskFlags(diffOf("src/a.ts", 11), { fixRun: false, largeChange: 10 }), ["large change: 11 lines changed, over 10"]);
});
