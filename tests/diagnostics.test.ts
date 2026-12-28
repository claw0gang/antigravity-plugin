import assert from "node:assert/strict";
import test from "node:test";
import { createAttemptEvidence } from "../src/cli/attempt-evidence.ts";
import { AgyProcessError, runAgyStreamProcess } from "../src/cli/agy-process.ts";
import { SessionSnapshotStaleError } from "../src/host/session-runtime.ts";
import { AntigravityContextProjectionError, projectAntigravityHostContext } from "../src/harness/context-projection.ts";
import { appendDiagnostic, diagnosticError, nativeResultDiagnostic, reportTerminalFailure } from "../src/harness/diagnostics.ts";

test("terminal logger preserves rejected context categories without retaining adapter labels, indexes or text", () => {
  const rejected = (originRef: string, reason: string) => ({ originRef, disposition: "rejected-required" as const, reason });
  const error = new AntigravityContextProjectionError([
    rejected("inputProvenance", "Non-user provenance cannot be preserved by forwarding the prompt as a native user message"),
    rejected("runtimeContextFragments[728]", "No exact qualified carrier preserves priority and resource/tool dependencies"),
    rejected("runtimeContextFragments[729]", "No exact qualified carrier preserves priority and resource/tool dependencies"),
    rejected("disableTools", "Native prevention/tool-policy carrier is not qualified"),
    rejected("private-adapter", "secret event text"),
    { originRef: "prompt", disposition: "preserved", reason: "private prompt" },
  ]);
  const evidence = createAttemptEvidence();
  const failure = diagnosticError("session_prepare", new Error("private wrapper", { cause: error }), evidence);
  const warnings: string[] = [];
  reportTerminalFailure({ kind: "failed", source: "prompt", error: failure }, evidence, message => warnings.push(message));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /inputProvenance:provenance/);
  assert.deepEqual(warnings[0]!.match(/runtimeContextFragments:instruction_carrier/g), ["runtimeContextFragments:instruction_carrier"]);
  assert.match(warnings[0]!, /disableTools:tool_policy/);
  assert.match(warnings[0]!, /other:unsupported/);
  assert.doesNotMatch(warnings[0]!, /private|secret|728|729|dependencies|prompt:|host context:/);
  assert.equal(failure.cause, undefined);
});

test("an actual residual-policy rejection reaches the terminal warning", () => {
  const attempt = {
    prompt: "private child task", pluginHarnessToolPolicyRestricted: true,
    hostCapabilities: { assertActive() {} },
  } as Parameters<typeof projectAntigravityHostContext>[0];
  assert.throws(() => projectAntigravityHostContext(attempt, { phase: "fresh" }), (error) => {
    assert.ok(error instanceof AntigravityContextProjectionError);
    const evidence = createAttemptEvidence();
    const failure = diagnosticError("session_prepare", error, evidence);
    const warnings: string[] = [];
    reportTerminalFailure({ kind: "failed", source: "prompt", error: failure }, evidence, message => warnings.push(message));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /rejected=pluginHarnessToolPolicyRestricted:tool_policy\)/);
    assert.match(warnings[0]!, /AGY inference did not start for this attempt/);
    assert.doesNotMatch(warnings[0]!, /provider dispatch and outcome/);
    assert.doesNotMatch(warnings[0]!, /private child task/);
    return true;
  });
});

test("uncertain or started invocations never claim a pre-launch refusal", () => {
  for (const invocation of ["possible", "started"] as const) {
    const evidence = { ...createAttemptEvidence(), invocation };
    const error = diagnosticError("session_prepare", new Error("private"), evidence);
    assert.match(error.message, /provider dispatch and outcome are not established/);
    assert.doesNotMatch(error.message, /did not start|private/);
  }
});

test("only original sanitized text survives successive diagnostic composition", () => {
  const evidence = createAttemptEvidence();
  const native = nativeResultDiagnostic("INVALID", evidence);
  const raw = new Error(`${native.message}; synthetic-secret`);
  assert.doesNotMatch(appendDiagnostic(raw, "cleanup", raw, evidence).message, /native_result|synthetic-secret/u);

  native.message = "synthetic-secret";
  const cleanup = appendDiagnostic(native, "cleanup", raw, evidence);
  const settlement = appendDiagnostic(cleanup, "settlement", raw, evidence);
  const delivery = appendDiagnostic(settlement, "final_authority", raw, evidence);
  assert.deepEqual([...delivery.message.matchAll(/stage=(\w+)/gu)].map(match => match[1]),
    ["native_result", "cleanup", "settlement", "final_authority"]);
  assert.match(delivery.message, /^AGY returned INVALID;/u);
  assert.doesNotMatch(delivery.message, /synthetic-secret/u);
  assert.equal(delivery.cause, undefined);
  delivery.message = "mutated-private-message";
  const warnings: string[] = [];
  reportTerminalFailure({ kind: "failed", source: "prompt", error: delivery }, evidence, message => warnings.push(message));
  assert.match(warnings[0]!, /stage=native_result.*stage=settlement.*stage=final_authority/);
  assert.doesNotMatch(warnings[0]!, /mutated-private-message|synthetic-secret/);
});

test("an unbranded native denial logs only structural facts", () => {
  const evidence = createAttemptEvidence();
  evidence.terminal = { protocolComplete: true, nativeStatus: "SUCCESS", deniedActions: 1 };
  const warnings: string[] = [];
  reportTerminalFailure({ kind: "failed", source: "prompt", error: new Error("private-tool-label") },
    evidence, message => warnings.push(message));
  assert.match(warnings[0]!, /terminal=failed.*stage=native_result.*nativeStatus=SUCCESS; deniedActions=1/);
  assert.doesNotMatch(warnings[0]!, /private-tool-label/);
  assert.doesNotMatch(diagnosticError("strict_append", Object.assign(new Error("private"), { code: "EPRIVATE" }), evidence).message,
    /private/i);
});

test("safe diagnostics identify the primary callback cause without retaining authority values", async () => {
  const init = JSON.stringify({ event: "init", conversation_id: "private-conversation", init: {
    cwd: "/private/project", tools: [], permission_mode: "request-review", model: "fixture-model",
  } });
  let failure: AgyProcessError | undefined;
  try {
    await runAgyStreamProcess({ command: process.execPath, args: ["-e",
      `console.log(${JSON.stringify(init)});setInterval(()=>{},1000)`], timeoutMs: 5000,
      expectedModelId: "fixture-model", onEvent() {
        throw new SessionSnapshotStaleError(["pluginExtensions", "sessionId"]);
      } });
  } catch (error) {
    assert.ok(error instanceof AgyProcessError);
    failure = error;
  }
  assert.ok(failure);
  const message = diagnosticError("init_bind", failure, failure.evidence).message;
  assert.match(message, /stage=init_bind/);
  assert.match(message, /AgyProcessError\(kind=callback\)/);
  assert.match(message, /SessionSnapshotStaleError\(snapshot is stale; fields=pluginExtensions,sessionId\)/);
  assert.match(message, /inferenceChild=started/);
  assert.match(message, /provider dispatch and outcome are not established/);
  assert.doesNotMatch(message, /private-conversation|private\/project/);
});

test("unknown causes and stderr are never interpolated into safe diagnostics", () => {
  const evidence = createAttemptEvidence();
  evidence.invocation = "started";
  evidence.termination = { containment: "posix_process_group", cleanupComplete: true,
    exitCode: 4, signal: "SIGTERM", hostReason: "protocol" };
  const failure = new AgyProcessError("protocol", "private prompt", {
    cause: new Error("Bearer synthetic-secret /private/path project-id"),
    stderr: "synthetic-secret", evidence,
  });
  const diagnostic = diagnosticError("active_stream", failure, evidence);
  assert.equal(diagnostic.cause, undefined, "Gateway must not serialize the unsanitized cause chain");
  const message = diagnostic.message;
  assert.match(message, /AgyProcessError\(kind=protocol\) <- Error/);
  assert.match(message, /exit=4; signal=SIGTERM; hostReason=protocol; cleanup=confirmed/);
  assert.doesNotMatch(message, /private prompt|Bearer|synthetic-secret|private\/path|project-id/);
});

test("only exact native quota errors acquire a fixed operator hint", () => {
  const evidence = createAttemptEvidence();
  assert.match(nativeResultDiagnostic("ERROR", evidence, "5-hour usage limit reached").message, /openclaw antigravity usage/);
  const other = nativeResultDiagnostic("ERROR", evidence, "5-hour usage limit reached: private-path");
  assert.doesNotMatch(other.message, /antigravity usage|private-path/);
});
