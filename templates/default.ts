// The operator's process: grilling or wayfinder → /triage → ready-for-agent →
// an AFK run → ready-for-human → merge. The stage is the ticket's label on GitHub.
import { defineWorkflow, github, type Ticket } from "workbay";

const stageLabels = ["needs-triage", "ready-for-agent", "in-progress", "ready-for-human"];

function stateOf(ticket: Ticket): string {
  if (ticket.state === "closed") return "done";
  if (ticket.labels.includes("wayfinder:map")) return "wayfinder:map";
  return stageLabels.findLast((label) => ticket.labels.includes(label)) ?? "needs-triage";
}

const session = (label: string, command: string) => ({ label, kind: "pty" as const, command });

export default defineWorkflow({
  source: github({ repo: "OWNER/REPO" }),
  stateOf,
  async transition({ ticket, source, to }) {
    if (to === "done") return source.close(ticket.id);
    const others = ticket.labels.filter((label) => !stageLabels.includes(label));
    await source.setLabels(ticket.id, [...others, to]);
  },
  stages: {
    "needs-triage": {
      display: { label: "Triage" },
      actions: {
        triage: session("Triage", "/triage #{{TICKET}}"),
        grill: session("Grill", "/grill-with-docs #{{TICKET}}"),
        wayfinder: session("Open wayfinder session", "/wayfinder {{TICKET}}"),
        ready: { label: "Ready for agent", to: "ready-for-agent" },
      },
    },
    "wayfinder:map": {
      display: { label: "Map" },
      actions: {
        wayfinder: session("Open session", "/wayfinder {{TICKET}}"),
        split: session("Split into tickets", "/to-tickets #{{TICKET}}"),
      },
    },
    "ready-for-agent": {
      display: { label: "Ready" },
      actions: {
        refine: session("Refine brief", "/triage #{{TICKET}}"),
        back: { label: "Back to triage", to: "needs-triage" },
      },
    },
    "in-progress": {
      display: { label: "In progress" },
      actions: { stop: { label: "Hand to human", to: "ready-for-human" } },
    },
    "ready-for-human": {
      display: { label: "Human" },
      inbox: () => "waits for you",
      actions: {
        retry: { label: "Back to agent", to: "ready-for-agent" },
        done: { label: "Done", to: "done" },
      },
    },
    done: { display: { label: "Done" } },
  },
  roles: {
    planner: { model: "claude-sonnet-5-5", effort: "low" },
    implementer: { model: "claude-opus-5-5", effort: "low" },
    reviewer: { model: "claude-opus-5-5", effort: "medium" },
    merger: { model: "claude-haiku-5-5" },
  },
  prompts: {
    implement: `Fix ticket #{{TICKET}}.

Read it whole, with its comments, its parent and its blockers: \`workbay task view {{TICKET}}\`.
Work red-green-refactor, run the project's tests, and commit with \`Refs #{{TICKET}}\`.
Tick each acceptance criterion you checked in the ticket body and comment the proof of each.
End with <promise>COMPLETE</promise>, or with <promise>NEEDS-HUMAN</promise> after a comment that asks the human.

{{AUTONOMY}}`,
    review: `Review the branch of ticket #{{TICKET}} in this worktree: \`workbay task view {{TICKET}}\`.
Run the gates: {{GATES}}.
Judge the architecture first. When its shape is wrong, change no code and answer <architecture>blocked</architecture>
with <architecture-note>what is wrong</architecture-note>: the branch stays to the operator.
Otherwise improve readability without changing behaviour, commit, and answer <architecture>sound</architecture>.
Do not change the ticket's stage.`,
    merge: `Merge these branches into the checked-out base, one at a time, each with \`git merge --no-ff\`: {{BRANCHES}}.
Resolve conflicts yourself. Run the gates once, after the last merge: {{GATES}}.
When they fail, fix them in a separate commit. Do not push, and do not change any ticket.`,
  },
  gates: ["npm test"],
  prepare: ["npm ci"],
});
