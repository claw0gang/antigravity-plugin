import { constants } from "node:os";
import { AgyProcessError } from "../cli/agy-process.js";
import type { AttemptEvidence } from "../cli/attempt-evidence.js";
import { InvocationScopeError } from "../cli/invocation-scope.js";
import { SessionSnapshotStaleError } from "../host/session-runtime.js";
import type { agentHarnessAttemptTerminal } from "../host/terminal.js";
import { AgyStreamProtocolError } from "../protocol/agy-stream.js";
import { AntigravityContextProjectionError, UNSUPPORTED_AUTOMATIC_GIT_CREDIT } from "./context-projection.js";
import { AgyEffortError } from "./model-capabilities.js";

export type DiagnosticStage = "session_prepare" | "preflight" | "discovery" | "before_spawn" |
  "active_stream" | "init_bind" | "native_result" | "settlement" | "final_authority" | "strict_append" | "cleanup";

// Keep the original sanitized text by identity, not by the mutable Error
// message or a caller-supplied label. Composite diagnostics use the same path.
const safeDiagnostics = new WeakMap<Error, string>();

// Adapter dispositions may contain operator-defined labels and exception text.
// Retain only known field categories and reasons on the host diagnostic path.
const projectionFields = new Set([
  "inputProvenance", "currentInboundContext", "currentInboundContext.requestGitCoauthor", "prompt", "extraSystemPrompt", "gitCoauthorPrompt",
  "runtimeContextFragments", "explicitSkillSelections", "internalEvents", "contextEngine",
  "skillsSnapshot", "finalizePromptForResolvedTools", "disableTools", "toolsAllow", "toolExecutionAllow",
  "pluginHarnessToolPolicyRestricted", "pluginHarnessToolPolicySafeDeniedTools", "conversationToolPolicy",
  "toolOverrides", "permissionMode", "requireWorkspaceOnly", "requireWritableSandbox", "sandbox",
  "clientTools", "scheduledToolPolicy", "adapter.requirements", "namedAgentCarrier",
  "namedAgentCarrier.preserved", "nativeAgentDefinitionIdentity", "instruction requirement",
]);
const projectionReasons = new Map([
  ["Malformed host context or carrier input", "malformed"],
  ["Non-user provenance cannot be preserved by forwarding the prompt as a native user message", "provenance"],
  ["Committed tool handoff requires native tool-result history replay", "tool_handoff"],
  ["Separate inbound context has no qualified native data/priority carrier", "inbound_context"],
  ["Native projection of host context-engine assembly is not qualified", "context_engine"],
  ["The exact native tool surface required to finalize guidance is unavailable", "tool_guidance"],
  ["Internal-event provenance requires a qualified context adapter", "event_provenance"],
  ["Native prevention/tool-policy carrier is not qualified", "tool_policy"],
  ["Configured native agent lacks a current exact qualified definition identity", "native_definition"],
  ["No exact qualified carrier preserves priority and resource/tool dependencies", "instruction_carrier"],
  [UNSUPPORTED_AUTOMATIC_GIT_CREDIT, "automatic_git_coauthor_unsupported"],
]);

function rejectedProjectionFacts(error: AntigravityContextProjectionError): string {
  const facts = new Set<string>();
  for (const entry of error.dispositions) {
    if (entry.disposition !== "rejected-required") continue;
    const indexed = /^(runtimeContextFragments|explicitSkillSelections)\[\d+\]$/u.exec(entry.originRef);
    const field = indexed?.[1] ?? (projectionFields.has(entry.originRef) ? entry.originRef : "other");
    facts.add(`${field}:${projectionReasons.get(entry.reason) ?? "unsupported"}`);
  }
  return `AntigravityContextProjectionError(cannot preserve required host context; rejected=${[...facts].join(",")})`;
}

function safeDiagnostic(message: string): Error {
  const diagnostic = new Error(message);
  safeDiagnostics.set(diagnostic, message);
  return diagnostic;
}

export function terminalDiagnostic(terminal: ReturnType<typeof agentHarnessAttemptTerminal.normalize>): unknown {
  return terminal.kind === "ok" ? undefined : terminal.kind === "failed" ? terminal.error : terminal.failure?.error;
}

// Preserve synchronous authority checks at the commit edge. Classify their
// errors at the outer harness boundary without copying the host's message.
const authorityFailures = new WeakSet<object>();
function rethrowAuthorityFailure(cause: unknown): never {
  const error = cause instanceof Error ? cause : new Error("ANTIGRAVITY final authority revoked");
  authorityFailures.add(error);
  throw error;
}

export function assertFinalAuthority(check: () => void | Promise<void>): void | Promise<void> {
  try { return check()?.catch(rethrowAuthorityFailure); }
  catch (cause) { return rethrowAuthorityFailure(cause); }
}

export function deliveryFailureStage(error: unknown): "final_authority" | "strict_append" {
  return error instanceof Error && authorityFailures.has(error) ? "final_authority" : "strict_append";
}

export function reportTerminalFailure(
  terminal: ReturnType<typeof agentHarnessAttemptTerminal.normalize>,
  evidence: AttemptEvidence,
  warn?: (message: string) => void,
): void {
  if (terminal.kind === "ok" || !warn) return;
  const error = terminalDiagnostic(terminal);
  // Some native outcomes carry human-facing text, including denied action
  // labels. Only publish our original allowlisted message or structural facts.
  const message = error instanceof Error ? safeDiagnostics.get(error) : undefined;
  try { warn(`terminal=${terminal.kind} ${message ?? diagnosticError("native_result", undefined, evidence).message}`); }
  catch { /* Logging cannot change the outcome or authorize another turn. */ }
}

export function appendDiagnostic(
  primary: unknown, stage: DiagnosticStage, original: unknown, evidence: AttemptEvidence,
): Error {
  const secondary = diagnosticError(stage, original, evidence);
  const prior = primary instanceof Error ? safeDiagnostics.get(primary) : undefined;
  return prior ? safeDiagnostic(`${prior}; secondary=${secondary.message}`) : secondary;
}

export function nativeResultDiagnostic(reason: "ERROR" | "INVALID" | "error", evidence: AttemptEvidence, nativeError?: string): Error {
  const disposition = reason === "error" ? "AGY reported finished_reason error" : `AGY returned ${reason}`;
  const limit = nativeError?.trim().toLowerCase();
  const hint = limit === "5-hour usage limit reached" || limit === "organization prepaid ai credits are empty"
    ? "; AGY reported a usage limit. Check openclaw antigravity usage" : "";
  return safeDiagnostic(`${disposition}${hint}; native diagnostic withheld. ${diagnosticError("native_result", undefined, evidence).message}`);
}

/** Report only allowlisted types and structural facts. Native messages, paths,
 * identifiers, stderr and arbitrary cause text can contain credentials or prompts. */
export function diagnosticError(stage: DiagnosticStage, original: unknown, evidence: AttemptEvidence): Error {
  const chain: string[] = [];
  const visited = new Set<unknown>();
  let cursor: unknown = original;
  while (cursor instanceof Error && !visited.has(cursor) && chain.length < 8) {
    visited.add(cursor);
    if (cursor instanceof AntigravityContextProjectionError) {
      chain.push(rejectedProjectionFacts(cursor));
    } else if (cursor instanceof SessionSnapshotStaleError) {
      chain.push(`SessionSnapshotStaleError(snapshot is stale; fields=${cursor.fields.join(",")})`);
    } else if (cursor instanceof AgyProcessError) {
      chain.push(`AgyProcessError(kind=${cursor.kind})`);
    } else if (cursor instanceof InvocationScopeError) {
      chain.push(`InvocationScopeError(kind=${cursor.kind})`);
    } else if (cursor instanceof AgyEffortError) {
      const kind = ["unverified-report", "unsupported-level", "fixed-or-unobserved", "effective-model-unverified", "resume-variant-change", "probe-unavailable"].includes(cursor.kind) ? cursor.kind : "unverified-report";
      chain.push(`AgyEffortError(${kind}; refresh or select the exact native variant; reset before changing a bound variant)`);
    } else if (cursor instanceof AgyStreamProtocolError) {
      chain.push(`AgyStreamProtocolError(code=${cursor.code})`);
    } else {
      const code = (cursor as NodeJS.ErrnoException).code;
      const knownMessages: ReadonlyArray<readonly [string, string]> = [
        ["ANTIGRAVITY requires host-owned execution tools", "host-owned execution tools required"],
        ["ANTIGRAVITY requires a host canonical session adapter", "host canonical session adapter required"],
        ["ANTIGRAVITY cannot preserve required host context:", "cannot preserve required host context"],
        ["ANTIGRAVITY canonical binding changed during preparation;", "binding changed during preparation"],
        ["ANTIGRAVITY resume native tool policy changed or is unproven;", "native tool policy changed or is unproven"],
        ["ANTIGRAVITY session attempt generation is stale", "attempt generation changed"],
        ["failed to persist ANTIGRAVITY canonical session", "canonical mutation rejected"],
        ["ANTIGRAVITY session settlement callback retired", "settlement deadline expired"],
        ["ANTIGRAVITY final result generation is stale or not settled", "settled generation changed"],
        ["ANTIGRAVITY assistant transcript admission does not match", "transcript admission mismatch"],
        ["ANTIGRAVITY completed assistant transcript target changed", "strict append rejected"],
        ["ANTIGRAVITY completed assistant transcript was unexpectedly suppressed", "strict append suppressed"],
      ];
      const known = knownMessages.find(([prefix]) => cursor instanceof Error && cursor.message.startsWith(prefix));
      chain.push(known ? `Error(${known[1]})` : typeof code === "string" && Object.hasOwn(constants.errno, code) ? `Error(code=${code})` : "Error");
    }
    cursor = cursor.cause;
  }
  if (!chain.length) chain.push("unknown");
  const termination = evidence.termination;
  const safeHostReasons = new Set(["spawn", "protocol", "aborted", "timeout", "native_timeout",
    "process_terminal_mismatch", "output_limit", "callback", "cleanup"]);
  const facts = [
    `stage=${stage}`,
    `cause=${chain.join(" <- ")}`,
    `inferenceChild=${evidence.invocation}`,
    ...(Number.isSafeInteger(termination.exitCode) ? [`exit=${termination.exitCode}`] : []),
    ...(termination.signal !== undefined && Object.hasOwn(constants.signals, termination.signal) ? [`signal=${termination.signal}`] : []),
    ...(termination.hostReason && safeHostReasons.has(termination.hostReason) ? [`hostReason=${termination.hostReason}`] : []),
    `cleanup=${termination.cleanupComplete ? "confirmed" : "unconfirmed"}`,
    ...(["SUCCESS", "ERROR", "INVALID", "CANCELED", "INTERRUPTED", "WAITING", "RUNNING"].includes(evidence.terminal.nativeStatus ?? "")
      ? [`nativeStatus=${evidence.terminal.nativeStatus}`] : []),
    ...(["unknown_agent", "other"].includes(evidence.terminal.nativeStartupError ?? "")
      ? [`nativeStartupError=${evidence.terminal.nativeStartupError}`] : []),
    ...(Number.isSafeInteger(evidence.terminal.deniedActions) && (evidence.terminal.deniedActions ?? 0) > 0
      ? [`deniedActions=${evidence.terminal.deniedActions}`] : []),
    ...(evidence.terminal.nativeTimeout ? ["nativeTimeout=observed"] : []),
    ...(evidence.terminal.nativeCriticalWarning ? ["nativeCriticalWarning=observed"] : []),
  ];
  // Do not retain the original cause: Gateway formatters traverse Error.cause
  // and would otherwise expose untrusted native messages, paths or credentials.
  const outcome = stage === "session_prepare" && evidence.invocation === "not_started"
    ? "AGY inference did not start for this attempt"
    : "provider dispatch and outcome are not established";
  return safeDiagnostic(`ANTIGRAVITY execution failed (${facts.join("; ")}); ${outcome}`);
}
