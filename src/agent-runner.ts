// AFK agent runs (D12): the daemon hands an agent a prompt in a worktree and
// reads the signal it ends with, as castle-keep did.
import { query, type EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import { sdkHooks } from "./autonomy.ts";

export type Signal = "COMPLETE" | "NEEDS-HUMAN";

export interface AgentRun {
  cwd: string;
  prompt: string;
  model: string;
  effort?: EffortLevel;
  /** The run is cut after this long. */
  timeoutMs?: number;
  /** Added to the agent's environment: WORKBAY_PROJECT and WORKBAY_TICKET let `workbay task …` find its ticket. */
  env: Record<string, string>;
  /** The daemon MCP server of this run, with the operations of `workbay task …`; the planner has none. */
  mcpUrl?: string;
  /** Cuts the run: a hard stop of the executor. */
  signal?: AbortSignal;
}

export interface AgentOutcome {
  /** No signal means the pass ended without finishing; castle-keep runs another pass then. */
  signal?: Signal;
  /** What the agent asks the human, from `<needs-human>…</needs-human>`. */
  question?: string;
  output: string;
  sessionId?: string;
}

export interface AgentRunner {
  run(run: AgentRun): Promise<AgentOutcome>;
}

export function signalOf(output: string): Pick<AgentOutcome, "signal" | "question"> {
  if (output.includes("<promise>NEEDS-HUMAN</promise>")) {
    const question = /<needs-human>([\s\S]*?)<\/needs-human>/.exec(output)?.[1]?.trim();
    return question === undefined ? { signal: "NEEDS-HUMAN" } : { signal: "NEEDS-HUMAN", question };
  }
  if (output.includes("<promise>COMPLETE</promise>")) return { signal: "COMPLETE" };
  return {};
}

/** Runs Claude Code through the Agent SDK; the worktree is the agent's whole world, so permissions are bypassed and a PreToolUse hook keeps it there (D9). */
export const claudeAgentRunner: AgentRunner = {
  async run({ cwd, prompt, model, effort, timeoutMs, env, mcpUrl, signal }) {
    let output = "";
    let sessionId: string | undefined;
    const abortController = new AbortController();
    const stop = () => abortController.abort(new Error("the executor was stopped hard"));
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop);
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => abortController.abort(new Error(`the agent ran past ${timeoutMs} ms`)), timeoutMs);
    try {
      for await (const message of query({
        prompt,
        options: {
          abortController,
          cwd,
          model,
          ...(effort === undefined ? {} : { effort }),
          env: { ...process.env, ...env },
          ...(mcpUrl === undefined ? {} : { mcpServers: { workbay: { type: "http", url: mcpUrl } } }),
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
          hooks: sdkHooks(cwd),
        },
      })) {
        sessionId = message.session_id;
        if (message.type === "result") {
          if (message.subtype !== "success") throw new Error(`agent run failed: ${message.subtype}`);
          output = message.result;
        }
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
    return { output, ...signalOf(output), ...(sessionId === undefined ? {} : { sessionId }) };
  },
};
