import { performance } from "node:perf_hooks";
import { runAgyRawProcess } from "./agy-process.js";
import type { InvocationScope } from "./invocation-scope.js";

export const AGY_CAPABILITY_PREFLIGHT_TIMEOUT_MS = 10_000;
export const AGY_CAPABILITY_PREFLIGHT_OUTPUT_BYTES = 128 * 1024;
export const AGY_MINIMUM_SOURCE_TARGET = "1.1.28";
const REQUIRED_FLAGS = ["--input-format", "--output-format", "--model", "--conversation", "--print-timeout"] as const;
const STREAM_TRANSPORT_FLAGS = new Set(["--input-format", "--output-format"]);
const PARSER_PROBE_ARGS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "--model": ["--model", "antigravity-capability-probe"],
  "--conversation": ["--conversation", "00000000-0000-0000-0000-000000000000"],
  "--print-timeout": ["--print-timeout", "1s"],
  "--sandbox": ["--sandbox"],
  "--dangerously-skip-permissions": ["--dangerously-skip-permissions"],
  "--project": ["--project", "antigravity-capability-probe"],
  "--new-project": ["--new-project"],
  "--add-dir": ["--add-dir", "."],
  "--agent": ["--agent", "antigravity-capability-probe"],
  "--mode": ["--mode", "plan"],
});

type ProbeResult = { exitCode: number; stdout: string; stderr: string };
export type AgyCapabilityProbeExecutor = (params: {
  scope: InvocationScope; args: readonly string[]; timeoutMs: number; maxOutputBytes: number;
}) => Promise<ProbeResult>;

export type AgyCapabilityPreflight = Readonly<{
  version: string;
  /** Backward-compatible field name: required flags proven by help and/or bounded parser probe. */
  advertisedFlags: readonly string[];
  transport: "single-user-line-stdin-eof";
  semanticQualification: "not_executed";
}>;

export class AgyCapabilityError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgyCapabilityError";
  }
}

function atLeast(left: readonly number[], right: readonly [number, number, number]): boolean {
  for (let index = 0; index < 3; index++) {
    if (left[index]! > right[index]!) return true;
    if (left[index]! < right[index]!) return false;
  }
  return true;
}

export function parseAgyVersion(output: string): string {
  const match = /^(?:(?:antigravity(?:\s+cli)?|agy)(?:\s+version)?\s+)?v?(\d+)\.(\d+)\.(\d+)(?:\s*\([^\r\n]*\))?\s*$/iu.exec(output.trim());
  if (!match) throw new AgyCapabilityError("AGY --version did not identify a stable CLI version");
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const version = [major, minor, patch] as const;
  if (!version.every(Number.isSafeInteger) || !atLeast(version, [1, 1, 28])) {
    throw new AgyCapabilityError(`AGY CLI version is below the minimum supported version ${AGY_MINIMUM_SOURCE_TARGET}`);
  }
  return `${major}.${minor}.${patch}`;
}

function normalizeRequiredFlags(requiredFlags: readonly string[]): readonly string[] {
  const required = [...new Set([...REQUIRED_FLAGS, ...requiredFlags])];
  for (const flag of required) {
    if (!/^--[a-z][a-z0-9-]*$/u.test(flag)) throw new AgyCapabilityError("Invalid required AGY capability flag");
  }
  return Object.freeze(required);
}

function findHelpFlagIndex(lines: readonly string[], flag: string): number {
  // Match declarations, including "-p, --print". AGY's input description
  // also mentions --output-format and stderr can contain unrelated warnings.
  return lines.findIndex(line => /^\s*(?:-\w,?\s+)?(--[a-z][a-z0-9-]*)(?=[=\s]|$)/u.exec(line)?.[1] === flag);
}

function inspectHelpFlags(lines: readonly string[], required: readonly string[]): readonly string[] {
  for (const flag of required) {
    const index = findHelpFlagIndex(lines, flag);
    if (index < 0) throw new AgyCapabilityError(`AGY required capability missing: ${flag}`);
    if (flag === "--input-format" || flag === "--output-format") {
      let description = lines[index] ?? "";
      for (let next = index + 1; next < lines.length && !/--[a-z]/u.test(lines[next] ?? ""); next += 1) {
        description += ` ${lines[next]}`;
      }
      if (!/(?:^|[^a-z0-9-])stream-json(?:$|[^a-z0-9-])/u.test(description)) {
        throw new AgyCapabilityError(`AGY required capability missing: ${flag} stream-json`);
      }
    }
  }
  return Object.freeze([...required]);
}

function rootHelpProvesStreamTransport(lines: readonly string[]): boolean {
  try {
    inspectHelpFlags(lines, [...STREAM_TRANSPORT_FLAGS]);
    return true;
  } catch (error) {
    if (error instanceof AgyCapabilityError) return false;
    throw error;
  }
}

export function inspectAgyHelp(help: string, requiredFlags: readonly string[] = []): readonly string[] {
  return inspectHelpFlags(help.split(/\r?\n/u), normalizeRequiredFlags(requiredFlags));
}

/**
 * Bounded, closed-stdin parser checks only: never a prompt, auth workflow or model
 * turn. Root help is accepted when it advertises a required capability, but AGY
 * may omit valid print-mode flags from that surface. Known omitted flags are then
 * parser-probed with --help so help-format churn is not mistaken for capability
 * removal. This proves parser admission only; P02/P03/P06 still own semantics.
 */
export async function preflightAgyCapabilities(params: {
  scope: InvocationScope;
  requiredFlags?: readonly string[];
  requireExistingConversation?: boolean;
  execute?: AgyCapabilityProbeExecutor;
}): Promise<AgyCapabilityPreflight> {
  const deadline = Math.min(params.scope.deadlineMonoMs, performance.now() + AGY_CAPABILITY_PREFLIGHT_TIMEOUT_MS);
  const execute = params.execute ?? runAgyRawProcess;
  const required = normalizeRequiredFlags(params.requiredFlags ?? []);
  let outputBytes = 0;

  const query = async (args: readonly string[], label: string, expect: "success" | "rejection" = "success"): Promise<ProbeResult> => {
    params.scope.assertActive();
    const timeoutMs = deadline - performance.now();
    if (timeoutMs <= 0) throw new AgyCapabilityError("AGY capability preflight deadline expired");
    const remainingBytes = AGY_CAPABILITY_PREFLIGHT_OUTPUT_BYTES - outputBytes;
    if (remainingBytes <= 0) throw new AgyCapabilityError("AGY capability preflight output limit exceeded");
    const result = await execute({ scope: params.scope, args, timeoutMs, maxOutputBytes: remainingBytes });
    params.scope.assertActive();
    if (performance.now() >= deadline) throw new AgyCapabilityError("AGY capability preflight deadline expired");
    outputBytes += Buffer.byteLength(result.stdout, "utf8") + Buffer.byteLength(result.stderr, "utf8");
    if (outputBytes > AGY_CAPABILITY_PREFLIGHT_OUTPUT_BYTES) throw new AgyCapabilityError("AGY capability preflight output limit exceeded");
    if (expect === "rejection") {
      if (result.exitCode === 0) throw new AgyCapabilityError(`AGY --help ignores unknown options, cannot confirm ${label}`);
    } else if (result.exitCode !== 0) {
      throw new AgyCapabilityError(`AGY ${label} failed (exit ${result.exitCode}); native diagnostics withheld`);
    }
    return result;
  };

  try {
    const version = parseAgyVersion((await query(["--version"], "--version")).stdout);
    const versionParts = version.split(".").map(Number);
    // Older headless CLIs start a fresh conversation when --conversation is unknown.
    if (params.requireExistingConversation && !atLeast(versionParts, [1, 5, 20])) {
      throw new AgyCapabilityError("AGY 1.5.20 or newer is required to resume an existing conversation safely");
    }
    // Before 1.3.4, a missing --agent silently launched the default agent.
    if (required.includes("--agent") && !atLeast(versionParts, [1, 3, 4])) {
      throw new AgyCapabilityError("AGY 1.3.4 or newer is required to reject a missing named agent in headless mode");
    }
    // AGY 1.6.4 prints the entire option list to stderr on exit zero.
    const { stdout, stderr } = await query(["--help"], "--help");
    const lines = [stdout, stderr].join("\n").split(/\r?\n/u);

    // A single closed-stdin --help parse tests the complete combination of hidden flags.
    const hidden: string[] = [];
    const labels: string[] = [];
    for (const flag of required.filter((value) => !STREAM_TRANSPORT_FLAGS.has(value))) {
      if (findHelpFlagIndex(lines, flag) >= 0) continue;
      const probe = PARSER_PROBE_ARGS[flag];
      if (!probe) throw new AgyCapabilityError(`AGY required capability missing: ${flag}`);
      hidden.push(...probe);
      labels.push(flag);
    }

    if (!rootHelpProvesStreamTransport(lines)) {
      hidden.push("--input-format", "stream-json", "--output-format", "stream-json");
      labels.push("stream-json");
    }
    if (hidden.length) {
      const label = labels.join(" ");
      const probe = await query([...hidden, "--help"], `${label} parser probe`);
      // Some builds (including 1.6.4) echo root help even for unknown
      // options. Only trust an echo if the same parser rejects a control.
      if (probe.stdout === stdout && probe.stderr === stderr) {
        await query(["--antigravity-unsupported-flag", "--help"], label, "rejection");
      }
    }
    return Object.freeze({
      version,
      advertisedFlags: required,
      transport: "single-user-line-stdin-eof",
      semanticQualification: "not_executed",
    });
  } catch (cause) {
    if (cause instanceof AgyCapabilityError) throw cause;
    throw new AgyCapabilityError("AGY capability preflight failed before inference admission", { cause });
  }
}
