# Workbay

One place to run AI-assisted development across your projects: from a loose idea, through grilling and triage, to agents implementing tickets in parallel worktrees and merging the result.

Workbay grows out of [castle-keep](https://github.com/den-kozlov/castle-keep) (the AFK orchestrator) and a Claude Code kanban plugin (the human-in-the-loop side), and keeps the task vocabulary of [Matt Pocock's skills](https://github.com/mattpocock/skills): `needs-triage`, `ready-for-agent`, `ready-for-human`, `wayfinder:*`.

## Status

Planning. The design was charted with a wayfinder map; every decision so far lives in `docs/wayfinder/`:

- `docs/wayfinder/map.md` — the map: destination, 23 decisions, what is out of scope.
- `docs/wayfinder/castle-keep-inventory.md` — what castle-keep does today and what carries over.
- `docs/wayfinder/research.md` — GitHub relations, Claude Code hooks, loading TypeScript config, dependency on the skills.
- `docs/prototypes/task-tree.html` — clickable prototype of the task tree, "Now" strip, inbox and context panel (sample data).

Next: file the map as a `wayfinder:map` issue in this repo, then `/to-spec` → `/to-tickets`.

## Shape (as decided)

- A local **daemon** owns every session and run; browser windows are views. One daemon, all projects.
- **Workflow as code**: `.workbay/workflow.ts` in each project repo defines stages as a state machine over the tracker's labels, the actions per stage, inbox rules and the executor settings. `workbay init --template <name>` scaffolds it.
- **Executor**: the castle-keep loop (plan → implement → review → merge → close) without Sandcastle, behind `SandboxProvider` (first: plain git worktree) and `AgentRunner` (first: Claude Agent SDK).
- **HITL sessions**: Claude Code in a PTY behind `AgentAdapter`; hooks report to the daemon over HTTP, so the inbox knows which session is waiting for you.
- **Tracker adapters** as plugins: GitHub, beads, local markdown; agents reach the tracker only through `workbay task …` and the daemon's MCP server.

## License

MIT
