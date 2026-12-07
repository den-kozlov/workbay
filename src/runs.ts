// AFK runs, HITL sessions and the runs' event journal (D20), kept in `.workbay/state/workbay.db` of the project.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Signal } from "./agent-runner.ts";
import type { ReportItem } from "./verification.ts";

export type RunStatus = "running" | "complete" | "needs-human" | "incomplete" | "failed";

export type RunEvent =
  | { type: "run-start"; run: string; ticket: string; role: string }
  | { type: "phase"; run: string; phase: "create" | "agent" }
  | { type: "flag"; run: string; flag: string }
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
  /** Warnings raised before the agent started, e.g. "no verification plan". */
  flags?: string[];
  startedAt: string;
}

/** A session as SQLite keeps it, enough to show it and resume it after a restart. */
export interface SessionRow {
  id: string;
  project: string;
  ticket: string;
  action: string;
  status: "running" | "exited" | "failed";
  startedAt: string;
  endedAt: string | null;
  error: string | null;
  log: string;
  cwd: string | null;
}

/** One session or run of a ticket, as its history shows it. */
export interface HistoryEntry {
  id: string;
  kind: "session" | "run";
  /** The session's action or the run's role. */
  type: string;
  status: string;
  startedAt: string;
  endedAt?: string;
}

/** The project's database file; it exists once a run or session started there. */
export function databaseOf(projectPath: string): string {
  return join(projectPath, ".workbay", "state", "workbay.db");
}

export class RunStore {
  private readonly db: DatabaseSync;

  constructor(projectPath: string) {
    const file = databaseOf(projectPath);
    const dir = dirname(file);
    mkdirSync(dir, { recursive: true });
    // The state is the daemon's, never the repo's: the directory ignores itself.
    writeFileSync(join(dir, ".gitignore"), "*\n");
    this.db = new DatabaseSync(file);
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
    // A database made before sessions has no log column, one made before resume no cwd, one before verification no verification.
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('runs')").all() as { name: string }[];
    for (const column of ["log", "cwd", "verification"]) if (!columns.some(({ name }) => name === column)) this.db.exec(`ALTER TABLE runs ADD COLUMN ${column} TEXT`);
  }

  /** Runs and sessions still marked running died with the last daemon: they are closed as failed. */
  closeOrphans(endedAt: string): void {
    this.db.prepare("UPDATE runs SET status = 'failed', ended_at = ?, error = 'the daemon stopped' WHERE status = 'running'").run(endedAt);
  }

  /** The HITL sessions recorded, oldest first. */
  sessions(): SessionRow[] {
    return this.db
      .prepare("SELECT id, project, ticket, role AS action, status, started_at AS startedAt, ended_at AS endedAt, error, log, cwd FROM runs WHERE mode = 'pty' ORDER BY started_at")
      .all() as unknown as SessionRow[];
  }

  /** The sessions and runs of a ticket, newest first. */
  history(ticket: string): HistoryEntry[] {
    const rows = this.db
      .prepare("SELECT id, mode, role, status, started_at, ended_at FROM runs WHERE ticket = ? ORDER BY started_at DESC")
      .all(ticket) as { id: string; mode: string; role: string; status: string; started_at: string; ended_at: string | null }[];
    return rows.map((row) => ({
      id: row.id,
      kind: row.mode === "pty" ? "session" : "run",
      type: row.role,
      status: row.status,
      startedAt: row.started_at,
      ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
    }));
  }

  /** The verification report of the ticket's latest run that gave one. */
  verificationReport(ticket: string): ReportItem[] | undefined {
    const row = this.db
      .prepare("SELECT verification FROM runs WHERE ticket = ? AND verification IS NOT NULL ORDER BY started_at DESC LIMIT 1")
      .get(ticket) as { verification: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.verification) as ReportItem[]);
  }

  /** A resumed session runs again under its own row. */
  reopen(id: string): void {
    this.db.prepare("UPDATE runs SET status = 'running', ended_at = NULL, error = NULL WHERE id = ?").run(id);
  }

  start(run: RunView): void {
    this.db
      .prepare("INSERT INTO runs (id, project, ticket, mode, role, status, started_at) VALUES (?, ?, ?, 'sdk', ?, ?, ?)")
      .run(run.id, run.project, run.ticket, run.role, run.status, run.startedAt);
  }

  /** A HITL session: mode `pty`, its action in the role column. */
  startSession(session: { id: string; project: string; ticket: string; action: string; status: string; startedAt: string; log: string; cwd: string }): void {
    this.db
      .prepare("INSERT INTO runs (id, project, ticket, mode, role, status, started_at, log, cwd) VALUES (?, ?, ?, 'pty', ?, ?, ?, ?, ?)")
      .run(session.id, session.project, session.ticket, session.action, session.status, session.startedAt, session.log, session.cwd);
  }

  update(id: string, fields: Partial<Record<"worktree" | "branch" | "session_id" | "signal" | "question" | "diff" | "error" | "status" | "ended_at" | "verification", string>>): void {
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
