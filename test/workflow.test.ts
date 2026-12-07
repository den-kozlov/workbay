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
