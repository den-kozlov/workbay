// AFK runs, HITL sessions and the runs' event journal (D20), kept in `.workbay/state/workbay.db` of the project.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Signal } from "./agent-runner.ts";
import type { AnswerRoute, Question } from "./inbox.ts";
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

/** A run or session that failed, as the inbox shows it. */
export interface FailedRun {
  id: string;
  ticket: string;
  mode: "sdk" | "pty";
  error: string;
  since: string;
}

/** A branch awaiting merge: it passed review and the gates but is not in the base yet. */
export interface AwaitingMerge {
  ticket: string;
  branch: string;
  signal?: Signal;
  question?: string;
  /** The merger's attempts in a row that left the branch out of the base. */
  failedMerges: number;
  since: string;
}

/** A question an AFK run asked, open until the operator answers it. */
export interface AskedQuestion extends Question {
  ticket: string;
  since: string;
}

/** One session, run, question or answer of a ticket, as its history shows it. */
export interface HistoryEntry {
  id: string;
  kind: "session" | "run" | "question" | "answer";
  /** The session's action, the run's role, the question or the answer. */
  type: string;
  /** A question is `open` or `answered`; an answer gives its route. */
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
      CREATE TABLE IF NOT EXISTS questions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL, run TEXT, asked_at TEXT NOT NULL, question TEXT NOT NULL,
        answer TEXT, route TEXT, answered_at TEXT, briefed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS dismissed (item TEXT PRIMARY KEY, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS flagged (ticket TEXT PRIMARY KEY, flags TEXT NOT NULL, since TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS looping (ticket TEXT PRIMARY KEY, fix_runs INTEGER NOT NULL, since TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS loop_base (ticket TEXT PRIMARY KEY, runs INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS awaiting_merge (
        ticket TEXT PRIMARY KEY, branch TEXT NOT NULL, signal TEXT, question TEXT, failed_merges INTEGER NOT NULL DEFAULT 0, since TEXT NOT NULL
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
    const runs: HistoryEntry[] = rows.map((row) => ({
      id: row.id,
      kind: row.mode === "pty" ? "session" : "run",
      type: row.role,
      status: row.status,
      startedAt: row.started_at,
      ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
    }));
    const dialog = this.db
      .prepare("SELECT seq, asked_at, question, answer, route, answered_at FROM questions WHERE ticket = ?")
      .all(ticket) as { seq: number; asked_at: string; question: string; answer: string | null; route: string | null; answered_at: string | null }[];
    const entries = dialog.flatMap((row): HistoryEntry[] => {
      const asked: HistoryEntry = { id: `question-${row.seq}`, kind: "question", type: (JSON.parse(row.question) as Question).question, status: row.answer === null ? "open" : "answered", startedAt: row.asked_at };
      if (row.answer === null || row.route === null || row.answered_at === null) return [asked];
      return [asked, { id: `answer-${row.seq}`, kind: "answer", type: row.answer, status: row.route, startedAt: row.answered_at }];
    });
    // The answer of a dialog sorts before its question when both carry the same time.
    return [...runs, ...entries].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || Number(b.kind === "answer") - Number(a.kind === "answer"));
  }

  /** An AFK run's question; a newer one on the same ticket replaces the open one. */
  ask(ticket: string, run: string | undefined, question: Question, askedAt: string): void {
    this.db.prepare("DELETE FROM questions WHERE ticket = ? AND answer IS NULL").run(ticket);
    this.db.prepare("INSERT INTO questions (ticket, run, asked_at, question) VALUES (?, ?, ?, ?)").run(ticket, run ?? null, askedAt, JSON.stringify(question));
  }

  /** The questions no one answered yet, oldest first. */
  openQuestions(): AskedQuestion[] {
    const rows = this.db.prepare("SELECT ticket, asked_at, question FROM questions WHERE answer IS NULL ORDER BY seq").all() as { ticket: string; asked_at: string; question: string }[];
    return rows.map((row) => ({ ...(JSON.parse(row.question) as Question), ticket: row.ticket, since: row.asked_at }));
  }

  answer(ticket: string, answer: string, route: AnswerRoute, answeredAt: string): void {
    this.db.prepare("UPDATE questions SET answer = ?, route = ?, answered_at = ? WHERE ticket = ? AND answer IS NULL").run(answer, route, answeredAt, ticket);
  }

  /** The answered dialog the ticket's next run has not read yet; the call marks it read. */
  takeAnswer(ticket: string): { question: string; answer: string } | undefined {
    const row = this.db
      .prepare("SELECT seq, question, answer FROM questions WHERE ticket = ? AND answer IS NOT NULL AND briefed = 0 ORDER BY seq DESC LIMIT 1")
      .get(ticket) as { seq: number; question: string; answer: string } | undefined;
    if (row === undefined) return undefined;
    this.db.prepare("UPDATE questions SET briefed = 1 WHERE ticket = ? AND answer IS NOT NULL").run(ticket);
    return { question: (JSON.parse(row.question) as Question).question, answer: row.answer };
  }

  /** The verification report of the ticket's latest run that gave one. */
  verificationReport(ticket: string): ReportItem[] | undefined {
    const row = this.db
      .prepare("SELECT verification FROM runs WHERE ticket = ? AND verification IS NOT NULL ORDER BY started_at DESC LIMIT 1")
      .get(ticket) as { verification: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.verification) as ReportItem[]);
  }

  /**
   * The runs and sessions that failed with an error, oldest first, but those a later implementer run on the ticket answers
   * and those the operator dismissed. A session whose turn failed stays running with its error.
   */
  failures(): FailedRun[] {
    return this.db
      .prepare(
        `SELECT f.id, f.ticket, f.mode, f.error, COALESCE(f.ended_at, f.started_at) AS since FROM runs f
         WHERE f.error IS NOT NULL AND f.status IN ('failed', 'running')
           AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.ticket = f.ticket AND r.mode = 'sdk' AND r.role = 'implementer' AND r.started_at > f.started_at)
           AND NOT EXISTS (SELECT 1 FROM dismissed d WHERE d.item = 'failure:' || f.id)
         ORDER BY f.started_at`,
      )
      .all() as unknown as FailedRun[];
  }

  /** The risk flags of the ticket's last flagged run; they replace the ticket's earlier flags. */
  flag(ticket: string, flags: string[], since: string): void {
    this.db.prepare("INSERT OR REPLACE INTO flagged (ticket, flags, since) VALUES (?, ?, ?)").run(ticket, JSON.stringify(flags), since);
  }

  /** The operator dismissed the ticket's flags. */
  unflag(ticket: string): void {
    this.db.prepare("DELETE FROM flagged WHERE ticket = ?").run(ticket);
  }

  flagged(): { ticket: string; flags: string[]; since: string }[] {
    const rows = this.db.prepare("SELECT ticket, flags, since FROM flagged").all() as { ticket: string; flags: string; since: string }[];
    return rows.map((row) => ({ ticket: row.ticket, flags: JSON.parse(row.flags) as string[], since: row.since }));
  }

  /** The ticket reached maxFixRuns; the executor leaves it alone. */
  loop(ticket: string, fixRuns: number, since: string): void {
    this.db.prepare("INSERT OR REPLACE INTO looping (ticket, fix_runs, since) VALUES (?, ?, ?)").run(ticket, fixRuns, since);
  }

  /** The operator dismissed the ticket's loop: its fix runs so far are forgiven. */
  unloop(ticket: string, base: number): void {
    this.db.prepare("DELETE FROM looping WHERE ticket = ?").run(ticket);
    this.db.prepare("INSERT OR REPLACE INTO loop_base (ticket, runs) VALUES (?, ?)").run(ticket, base);
  }

  looping(): { ticket: string; fixRuns: number; since: string }[] {
    return this.db.prepare("SELECT ticket, fix_runs AS fixRuns, since FROM looping").all() as { ticket: string; fixRuns: number; since: string }[];
  }

  loopBases(): { ticket: string; runs: number }[] {
    return this.db.prepare("SELECT ticket, runs FROM loop_base").all() as { ticket: string; runs: number }[];
  }

  /** The ticket's branch passed review and the gates: it waits for the merger, with its run's ending. */
  awaitMerge(ticket: string, branch: string, ending: { signal?: Signal; question?: string }, since: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO awaiting_merge (ticket, branch, signal, question, since) VALUES (?, ?, ?, ?, ?)")
      .run(ticket, branch, ending.signal ?? null, ending.question ?? null, since);
  }

  awaitingMerge(): AwaitingMerge[] {
    const rows = this.db.prepare("SELECT ticket, branch, signal, question, failed_merges, since FROM awaiting_merge ORDER BY since").all() as {
      ticket: string; branch: string; signal: Signal | null; question: string | null; failed_merges: number; since: string;
    }[];
    return rows.map((row) => ({
      ticket: row.ticket,
      branch: row.branch,
      ...(row.signal === null ? {} : { signal: row.signal }),
      ...(row.question === null ? {} : { question: row.question }),
      failedMerges: row.failed_merges,
      since: row.since,
    }));
  }

  /** The merger left the branch out of the base once more; `since` dates the inbox item. */
  mergeFailed(ticket: string, since: string): void {
    this.db.prepare("UPDATE awaiting_merge SET failed_merges = failed_merges + 1, since = ? WHERE ticket = ?").run(since, ticket);
  }

  /** The operator dismissed the merge failure: the merger gets the branch again. */
  retryMerge(ticket: string): void {
    this.db.prepare("UPDATE awaiting_merge SET failed_merges = 0 WHERE ticket = ?").run(ticket);
  }

  /** The branch was merged, or is gone. */
  merged(ticket: string): void {
    this.db.prepare("DELETE FROM awaiting_merge WHERE ticket = ?").run(ticket);
  }

  /** The operator dismissed an inbox item; it stays out of the inbox. */
  dismiss(item: string, at: string): void {
    this.db.prepare("INSERT OR REPLACE INTO dismissed (item, at) VALUES (?, ?)").run(item, at);
  }

  isDismissed(item: string): boolean {
    return this.db.prepare("SELECT 1 FROM dismissed WHERE item = ?").get(item) !== undefined;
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
