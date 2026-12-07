// The Claude plan windows in the AgentRunner core (D12): near a limit, a new
// agent waits for the window to reset, so the executor leaves the operator's
// interactive quota alone. castle-keep's claude-limits plugin, without the gate.
import type { AgentRun, AgentRunner } from "./agent-runner.ts";

/** One plan window: how full it is, in percent (it can pass 100), and when it rolls over. */
export interface LimitWindow {
  percent: number;
  /** ISO time; undefined when the source did not say. */
  resetsAt?: string;
}

export interface LimitWindows {
  fiveHour: LimitWindow;
  sevenDay: LimitWindow;
}

/** Reads the windows; undefined when no plan windows apply (an API key, or no OAuth token). Throws when it cannot read them. */
export type LimitSource = () => Promise<LimitWindows | undefined>;

/** At these percents new agents wait. */
export const limitStops = { fiveHour: 90, sevenDay: 95 } as const;

/** Slack after a reset, so the next reading sees the new window. */
export const resetMarginMs = 2 * 60_000;

/** The wait when a window is full and its reset is unknown, or the windows cannot be read: no data means no new work. */
export const unknownResetWaitMs = 60_000;

/** How long a new agent waits: undefined below the stops, else to the latest reset of a full window plus the margin. */
export function limitWait(windows: LimitWindows, now: number, marginMs = resetMarginMs): number | undefined {
  const full = [
    windows.fiveHour.percent >= limitStops.fiveHour ? windows.fiveHour : undefined,
    windows.sevenDay.percent >= limitStops.sevenDay ? windows.sevenDay : undefined,
  ].filter((window) => window !== undefined);
  if (full.length === 0) return undefined;
  const resets = full.map((window) => (window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt)));
  if (resets.some(Number.isNaN)) return unknownResetWaitMs;
  return Math.max(Math.max(...resets) + marginMs - now, 0);
}

export interface LimitGate {
  source: LimitSource;
  marginMs?: number;
  /** The windows of each reading, for the header. */
  read?(windows: LimitWindows | undefined): void;
  /** Waits `ms` before the next reading; told why. */
  wait(ms: number, reason: string): Promise<void>;
  /** A stopped daemon starts no agent: the wait ends and the run goes ahead to fail or finish fast. */
  stopped(): boolean;
}

/** The runner behind the gate: each run starts only when both windows are below their stops. */
export function limitedRunner(runner: AgentRunner, gate: LimitGate): AgentRunner {
  return {
    async run(run: AgentRun) {
      while (!gate.stopped()) {
        let ms: number | undefined;
        let reason: string;
        try {
          const windows = await gate.source();
          gate.read?.(windows);
          ms = windows === undefined ? undefined : limitWait(windows, Date.now(), gate.marginMs);
          reason = windows === undefined ? "" : `5h ${windows.fiveHour.percent.toFixed(0)}%, 7d ${windows.sevenDay.percent.toFixed(0)}%`;
        } catch (error) {
          ms = unknownResetWaitMs;
          reason = `limit data unavailable: ${(error as Error).message}`;
        }
        if (ms === undefined) break;
        await gate.wait(ms, reason);
      }
      return runner.run(run);
    },
  };
}

const usageCacheMs = 60_000;

/**
 * The windows of the account in CLAUDE_CODE_OAUTH_TOKEN, from the usage API of
 * Claude Code (undocumented; a 429 when polled often, so a reading lives a minute).
 */
export function claudeUsage(env: NodeJS.ProcessEnv = process.env): LimitSource {
  let cached: { at: number; windows: LimitWindows } | undefined;
  return async () => {
    const token = env.CLAUDE_CODE_OAUTH_TOKEN;
    if (!token) return undefined;
    if (cached !== undefined && Date.now() - cached.at < usageCacheMs) return cached.windows;
    const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`usage API answered HTTP ${response.status}`);
    const windows = parseUsage(await response.json());
    cached = { at: Date.now(), windows };
    return windows;
  };
}

type UsageWindow = { utilization?: unknown; resets_at?: unknown } | undefined;

export function parseUsage(body: unknown): LimitWindows {
  const { five_hour, seven_day } = (body ?? {}) as { five_hour?: UsageWindow; seven_day?: UsageWindow };
  const window = (usage: UsageWindow): LimitWindow => {
    if (typeof usage?.utilization !== "number") throw new Error("the usage API gave no five_hour/seven_day utilization");
    return { percent: usage.utilization, ...(typeof usage.resets_at === "string" ? { resetsAt: usage.resets_at } : {}) };
  };
  return { fiveHour: window(five_hour), sevenDay: window(seven_day) };
}
