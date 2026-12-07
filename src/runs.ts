// AFK runs, HITL sessions and the runs' event journal (D20), kept in `.workbay/state/workbay.db` of the project.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Signal } from "./agent-runner.ts";

export type RunStatus = "running" | "complete" | "needs-human" | "incomplete" | "failed";

export type RunEvent =
  | { type: "run-start"; run: string; ticket: string; role: string }
  | { type: "phase"; run: string; phase: "create" | "agent" }
  | { type: "agent-start"; run: string; role: string; model: string; note?: string }
  | { type: "agent-end"; run: string; signal?: Signal; question?: string }
  | { type: "agent-commits"; run: string; commits: string[] }
  | { type: "run-end"; run: string; status: RunStatus; error?: string };

/** One run as the Now strip shows it. */
export interface RunView {
  id: string;
  project: string;
  ticket: string;
  role: string;
  status: RunStatus;
  phase?: string;
  model?: string;
  /** A plugin's line on the agent row. */
  note?: string;
  branch?: string;
  startedAt: string;
}

export class RunStore {
  private readonly db: DatabaseSync;

  constructor(projectPath: string) {
    const dir = join(projectPath, ".workbay", "state");
    mkdirSync(dir, { recursive: true });
    // The state is the daemon's, never the repo's: the directory ignores itself.
    writeFileSync(join(dir, ".gitignore"), "*\n");
    this.db = new DatabaseSync(join(dir, "workbay.db"));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, ticket TEXT NOT NULL, mode TEXT NOT NULL, role TEXT NOT NULL,
        status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, worktree TEXT, branch TEXT,
        session_id TEXT, signal TEXT, question TEXT, diff TEXT, error TEXT, log TEXT
      );
      CREATE TABLE IF NOT EXISTS run_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT NOT NULL, at TEXT NOT NULL, event TEXT NOT NULL
      );
    `);
    // A database made before sessions has no log column.
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('runs')").all() as { name: string }[];
    if (!columns.some((column) => column.name === "log")) this.db.exec("ALTER TABLE runs ADD COLUMN log TEXT");
  }

  start(run: RunView): void {
    this.db
      .prepare("INSERT INTO runs (id, project, ticket, mode, role, status, started_at) VALUES (?, ?, ?, 'sdk', ?, ?, ?)")
      .run(run.id, run.project, run.ticket, run.role, run.status, run.startedAt);
  }

  /** A HITL session: mode `pty`, its action in the role column. */
  startSession(session: { id: string; project: string; ticket: string; action: string; status: string; startedAt: string; log: string }): void {
    this.db
      .prepare("INSERT INTO runs (id, project, ticket, mode, role, status, started_at, log) VALUES (?, ?, ?, 'pty', ?, ?, ?, ?)")
      .run(session.id, session.project, session.ticket, session.action, session.status, session.startedAt, session.log);
  }

  update(id: string, fields: Partial<Record<"worktree" | "branch" | "session_id" | "signal" | "question" | "diff" | "error" | "status" | "ended_at", string>>): void {
    const entries = Object.entries(fields);
    if (entries.length === 0) return;
    this.db
      .prepare(`UPDATE runs SET ${entries.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ?`)
      .run(...entries.map(([, value]) => value ?? null), id);
  }

  record(event: RunEvent): void {
    this.db.prepare("INSERT INTO run_events (run, at, event) VALUES (?, ?, ?)").run(event.run, new Date().toISOString(), JSON.stringify(event));
  }

  close(): void {
    this.db.close();
  }
}
