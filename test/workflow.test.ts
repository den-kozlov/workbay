import assert from "node:assert/strict";
import { test } from "node:test";
import { memory } from "../src/sources/memory.ts";
import { defineWorkflow, type Workflow } from "../src/workflow.ts";

test("defineWorkflow names the path of a wrong field", () => {
  const broken = { source: { list: 1, view: () => "x" }, stateOf: () => "x" } as unknown as Workflow;
  assert.throws(() => defineWorkflow(broken), { message: /^workflow\.source\.list: expected a function$/ });
});

test("defineWorkflow names a missing field", () => {
  assert.throws(() => defineWorkflow({ source: memory([]) } as Workflow), { message: /^workflow\.stateOf: / });
});

test("defineWorkflow validates the stages and names a wrong one", () => {
  const base = { source: memory([]), stateOf: () => "x" };
  assert.throws(() => defineWorkflow({ ...base, stages: { a: { onEnter: 1 } } } as unknown as Workflow), {
    message: /^workflow\.stages\.a\.onEnter: expected a function$/,
  });
  assert.throws(() => defineWorkflow({ ...base, stages: { a: { actions: { go: { to: "b" } } } } }), {
    message: /^workflow\.stages\.a\.actions\.go\.to: needs workflow\.transition$/,
  });
  assert.throws(() => defineWorkflow({ ...base, stages: { a: { colour: "red" } } } as unknown as Workflow), {
    message: /^workflow\.stages\.a: /,
  });
  const full: Workflow = {
    ...base,
    transition: () => undefined,
    stages: {
      a: {
        actions: { go: { label: "Go", to: "b" }, talk: { kind: "pty", command: "claude", model: "opus", cwd: "." } },
        onEnter: () => undefined,
        on: { comment: () => undefined },
        inbox: () => undefined,
        display: { label: "A", color: "#fff" },
      },
    },
  };
  assert.equal(defineWorkflow(full), full);
});
