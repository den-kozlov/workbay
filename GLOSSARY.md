# Workbay

Workbay runs the AI development cycle of the operator's projects in one place: triage, autonomous implementation in worktrees, review, verification and merge.

## Executor

**Fix run**:
An implementer run on a ticket that already had an implementer run. The executor starts one when the last run ended without a signal, or when review or the gates blocked its branch.
_Avoid_: retry, rerun

**Open question**:
A question an AFK run asked the operator and the operator has not answered yet. The executor does not take a ticket with an open question.
_Avoid_: pending question

**Branch awaiting merge**:
A ticket's branch that passed review and the gates but is not in the base yet, because the merger failed or a hard stop came first. It goes to the merger again without a new implementer run.
_Avoid_: settled ticket, sound branch
