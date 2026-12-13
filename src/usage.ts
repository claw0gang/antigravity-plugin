import { asRecord } from "./record.js";
import { AgyProcessError, runAgyRawProcess, type RunAgyRawProcessOptions } from "./cli/agy-process.js";
import type { ProviderPlugin } from "./host/types.js";

type FetchUsage = NonNullable<ProviderPlugin["fetchUsageSnapshot"]>;
export type AgyUsageSnapshot = NonNullable<Awaited<ReturnType<FetchUsage>>>;
type UsageRequest = {
  command: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};
type UsageRunner = (options: RunAgyRawProcessOptions) => Promise<{ exitCode: number; stdout: string }>;

const MAX_USAGE_TIME_MS = 10_000;
const identity = { provider: "antigravity", displayName: "Antigravity" };

function unavailable(error: string): AgyUsageSnapshot {
  return { ...identity, windows: [], error };
}

// Only projected provider labels are displayed. Do not echo CLI messages, responses or identity fields.
function label(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value)) return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 128 ? trimmed : undefined;
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function normalizeAgyUsage(payload: unknown, now = Date.now()): AgyUsageSnapshot {
  const envelope = asRecord(payload);
  const command = asRecord(envelope?.command);
  const data = asRecord(command?.data);
  if (envelope?.status !== "SUCCESS" || envelope.num_turns !== 0 || command?.name !== "usage" || !data) {
    return unavailable("AGY did not return a successful usage command result.");
  }
  const snapshot: AgyUsageSnapshot = { ...identity, windows: [] };
  const plan = label(data.plan);
  if (plan) snapshot.plan = plan;
  if (nonnegative(data.remaining_credits)) {
    snapshot.billing = [{ type: "balance", label: "AI credits", amount: data.remaining_credits, unit: "credits" }];
  }
  const amounts: string[] = [];
  for (const entry of Array.isArray(data.groups) ? data.groups : []) {
    const group = asRecord(entry);
    const groupLabel = label(group?.name);
    if (!groupLabel || !Array.isArray(group?.buckets)) continue;
    for (const item of group.buckets) {
      const bucket = asRecord(item);
      if (!bucket || (bucket.disabled !== undefined && bucket.disabled !== false)) continue;
      const window = label(bucket.window) ?? label(bucket.name) ?? label(bucket.id);
      if (!window) continue;
      let resetAt: number | undefined;
      if (bucket.reset_time != null) {
        if (typeof bucket.reset_time !== "string" ||
            !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(bucket.reset_time)) continue;
        const date = bucket.reset_time.slice(0, 10);
        const calendarDay = Date.parse(date);
        if (!Number.isFinite(calendarDay) || new Date(calendarDay).toISOString().slice(0, 10) !== date) continue;
        const parsed = Date.parse(bucket.reset_time);
        if (!Number.isFinite(parsed) || (parsed !== 0 && parsed <= now)) continue;
        // AGY reports the Unix epoch for an unopened window.
        if (parsed > 0) resetAt = parsed;
      }
      const remaining = bucket.remaining_fraction;
      if (nonnegative(remaining) && remaining <= 1) {
        snapshot.windows.push({
          label: window, groupLabel, usedPercent: 100 - remaining * 100,
          ...(resetAt === undefined ? {} : { resetAt }),
        });
      } else if (nonnegative(bucket.remaining_amount)) {
        // AGY may report an absolute quota without a unit or a total.
        const reset = resetAt === undefined ? "" : ` · resets ${new Date(resetAt).toISOString()}`;
        amounts.push(`${groupLabel} · ${window}: ${bucket.remaining_amount} remaining${reset}`);
      }
    }
  }
  if (amounts.length) snapshot.summary = amounts.join("\n");
  if (!snapshot.windows.length && !snapshot.billing?.length && !snapshot.summary) {
    snapshot.error = "AGY reported no current quota readings.";
  }
  return snapshot;
}

export async function collectAgyUsage(
  request: UsageRequest, run: UsageRunner = runAgyRawProcess,
): Promise<AgyUsageSnapshot> {
  const timeoutMs = Math.min(request.timeoutMs ?? MAX_USAGE_TIME_MS, MAX_USAGE_TIME_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || request.signal?.aborted) {
    return unavailable("AGY usage collection was canceled or timed out.");
  }
  try {
    const result = await run({
      ...request, args: ["usage", "--output-format", "json"], timeoutMs, maxOutputBytes: 256 * 1024,
    });
    if (request.signal?.aborted) return unavailable("AGY usage collection was canceled.");
    if (result.exitCode !== 0) return unavailable("AGY usage failed. Check the native CLI login and usage command.");
    return normalizeAgyUsage(JSON.parse(result.stdout) as unknown);
  } catch (error) {
    if (request.signal?.aborted || (error instanceof AgyProcessError && ["timeout", "aborted"].includes(error.kind))) {
      return unavailable("AGY usage collection was canceled or timed out.");
    }
    return unavailable("AGY usage is unavailable or returned unreadable output.");
  }
}

// Native CLI login has no transferable provider token. Decline generic auth fallback.
export function createAgyUsageHooks(command: string): Pick<ProviderPlugin, "resolveUsageAuth" | "fetchUsageSnapshot"> {
  return {
    resolveUsageAuth: () => ({ handled: true }),
    fetchUsageSnapshot(ctx) {
      if (ctx.provider !== "antigravity" || ctx.token || ctx.authProfileId || ctx.accountId || ctx.email ||
          ("requiredAuthProfileId" in ctx && ctx.requiredAuthProfileId)) {
        return unavailable("AGY native login cannot be attributed to an OpenClaw credential.");
      }
      return collectAgyUsage({
        command, env: ctx.env, timeoutMs: ctx.timeoutMs,
        ...(ctx.workspaceDir ? { cwd: ctx.workspaceDir } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    },
  };
}
