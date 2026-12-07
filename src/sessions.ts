// HITL sessions (D1, D12): an agent in a PTY of the daemon, driven from a browser tab.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node-pty";

export interface PtySpawn {
  cwd: string;
  /** The agent's own session id, which its hooks report back. */
  sessionId: string;
  /** The launch settings: the project's hooks merged with Workbay's. */
  settings: ClaudeSettings;
  /** Continue the agent's conversation `sessionId` (`claude --resume`) instead of starting it. */
  resume?: boolean;
  /** The opening prompt: any text, a slash command or not. */
  prompt?: string;
  model?: string;
  env: Record<string, string>;
}

export interface Pty {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(listener: (data: string) => void): void;
  onExit(listener: (code: number) => void): void;
  kill(): void;
}

export interface AgentAdapter {
  spawn(session: PtySpawn): Pty;
}

export type SessionStatus = "running" | "exited" | "failed";

/** One session as the API and its tab show it. */
export interface SessionView {
  id: string;
  project: string;
  ticket: string;
  /** The action that started it, which is the session's type. */
  action: string;
  status: SessionStatus;
  /** The agent stopped and waits for the operator's input. */
  waiting: boolean;
  /** What the agent said last, from the Stop hook. */
  lastMessage?: string;
  /** Why the agent failed, from the StopFailure hook. */
  error?: string;
  startedAt: string;
  url: string;
  title: string;
}

export function titleOf(session: Pick<SessionView, "project" | "ticket" | "action" | "status">): string {
  return `${session.project} · #${session.ticket} · ${session.action} · ${session.status}`;
}

/** The hook events Workbay listens to (`PreToolUse` keeps the agent in its cwd); each comes to the daemon as an HTTP POST with the agent's session_id. */
export const hookEvents = ["Stop", "UserPromptSubmit", "StopFailure", "SessionStart", "SessionEnd", "PreToolUse"] as const;

export type HookEvent = (typeof hookEvents)[number];

type HookMatcher = { matcher?: string; hooks: unknown[] };

export interface ClaudeSettings {
  hooks?: Record<string, HookMatcher[]>;
  [key: string]: unknown;
}

/** A .claude settings file that is not JSON. */
export class MalformedSettings extends Error {}

/** The project's Claude Code settings: .claude/settings.json under .claude/settings.local.json, hooks of both kept. */
export async function projectSettings(cwd: string): Promise<ClaudeSettings> {
  let merged: ClaudeSettings = {};
  for (const name of ["settings.json", "settings.local.json"]) {
    const file = join(cwd, ".claude", name);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    let parsed: ClaudeSettings;
    try {
      parsed = JSON.parse(text) as ClaudeSettings;
    } catch (error) {
      throw new MalformedSettings(`${file} is not valid JSON: ${(error as Error).message}`);
    }
    merged = withHooks({ ...merged, ...parsed }, merged.hooks ?? {});
  }
  return merged;
}

function withHooks(settings: ClaudeSettings, extra: Record<string, HookMatcher[]>): ClaudeSettings {
  const hooks: Record<string, HookMatcher[]> = { ...extra };
  for (const [event, matchers] of Object.entries(settings.hooks ?? {})) hooks[event] = [...(extra[event] ?? []), ...matchers];
  return { ...settings, hooks };
}

/** The settings a session launches with: the project's, its own hooks kept, plus Workbay's HTTP hooks on the daemon. */
export function launchSettings(project: ClaudeSettings, hookUrl: string): ClaudeSettings {
  const workbay = Object.fromEntries(hookEvents.map((event) => [event, [{ hooks: [{ type: "http", url: hookUrl }] }]]));
  return withHooks(project, workbay);
}

/** Claude Code in a node-pty terminal. */
export const claudeAgentAdapter: AgentAdapter = {
  spawn({ cwd, sessionId, resume, settings, prompt, model, env }) {
    const args = [
      resume === true ? "--resume" : "--session-id",
      sessionId,
      "--settings",
      JSON.stringify(settings),
      ...(model === undefined ? [] : ["--model", model]),
      ...(prompt === undefined ? [] : [prompt]),
    ];
    const pty = spawn("claude", args, { cwd, env: { ...process.env, ...env }, name: "xterm-256color", cols: 120, rows: 40 });
    return {
      write: (data) => pty.write(data),
      resize: (cols, rows) => pty.resize(cols, rows),
      onData: (listener) => void pty.onData(listener),
      onExit: (listener) => void pty.onExit(({ exitCode }) => listener(exitCode)),
      kill: () => pty.kill(),
    };
  },
};
