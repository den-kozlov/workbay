import assert from "node:assert/strict";
import { test } from "node:test";
import { hasPlan, verificationPlanOf, verificationReportOf } from "../src/verification.ts";

const body = `## What to build

- [ ] not a criterion

## Acceptance criteria

- [ ] The API answers 200.
- [x] The page shows it.
- a plain bullet

## Verification

Daemon API tests.
`;

test("the plan is the acceptance checklist and the ## Verification section", () => {
  assert.deepEqual(verificationPlanOf(body), {
    criteria: [
      { text: "The API answers 200.", checked: false },
      { text: "The page shows it.", checked: true },
    ],
    section: "Daemon API tests.",
  });
});

test("a ticket with neither has no plan", () => {
  assert.equal(hasPlan(verificationPlanOf("## What to build\n\nStuff.\n")), false);
  assert.equal(hasPlan(verificationPlanOf("## Verification\n\n")), false);
  assert.equal(hasPlan(verificationPlanOf("## Done when\n\n- [ ] it runs\n")), true);
});

test("the report keeps the well-formed items", () => {
  const output = `Done.<verification-report>[{"item":"API","result":"pass","evidence":"test ok"},{"item":"x","result":"maybe"}]</verification-report>`;
  assert.deepEqual(verificationReportOf(output), [{ item: "API", result: "pass", evidence: "test ok" }]);
  assert.equal(verificationReportOf("no report"), undefined);
  assert.equal(verificationReportOf("<verification-report>{oops</verification-report>"), undefined);
});
