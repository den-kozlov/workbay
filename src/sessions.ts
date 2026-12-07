// HITL sessions (D1, D12): an agent in a PTY of the daemon, driven from a browser tab.
import { spawn } from "node-pty";

export interface PtySpawn {
  cwd: string;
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
  startedAt: string;
  url: string;
  title: string;
}

export function titleOf(session: Pick<SessionView, "project" | "ticket" | "action" | "status">): string {
  return `${session.project} · #${session.ticket} · ${session.action} · ${session.status}`;
}

/** Claude Code in a node-pty terminal. */
export const claudeAgentAdapter: AgentAdapter = {
  spawn({ cwd, prompt, model, env }) {
    const args = [...(model === undefined ? [] : ["--model", model]), ...(prompt === undefined ? [] : [prompt])];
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
