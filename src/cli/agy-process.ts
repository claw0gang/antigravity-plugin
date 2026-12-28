import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";

import {
  AgyStreamAccumulator,
  AgyStreamProtocolError,
  type AgyStreamEvent,
  type AgyStreamPartialSnapshot,
  type AgyStreamSnapshot,
} from "../protocol/agy-stream.js";
import {
  createAttemptEvidence, recordAgyUsage, recordSnapshotAccounting, snapshotAttemptEvidence, type AttemptEvidence,
} from "./attempt-evidence.js";
import {
  createInvocationScope, InvocationScopeError, type InvocationScope,
} from "./invocation-scope.js";

export const AGY_PROCESS_LIMITS = Object.freeze({
  termGraceMs: 2_000, killDrainMs: 2_000, cleanupMs: 2_000, settlementMs: 6_000,
  callbackMs: 1_000, promptBytes: 1_048_576, eventBytes: 1_048_576,
  outputBytes: 33_554_432, stderrBytes: 65_536, queueBytes: 2_097_152,
});

export type AgyProcessFailureKind = "spawn" | "protocol" | "aborted" | "timeout" |
  "native_timeout" | "process_terminal_mismatch" | "output_limit" | "callback" | "cleanup";

export class AgyProcessError extends Error {
  readonly kind: AgyProcessFailureKind;
  readonly stderr: string;
  readonly evidence: AttemptEvidence;
  readonly partialSnapshot?: AgyStreamPartialSnapshot;
  constructor(kind: AgyProcessFailureKind, message: string, options?: {
    cause?: unknown; stderr?: string; evidence?: AttemptEvidence;
    partialSnapshot?: AgyStreamPartialSnapshot;
  }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AgyProcessError";
    this.kind = kind;
    this.stderr = options?.stderr ?? "";
    this.evidence = snapshotAttemptEvidence(options?.evidence ?? createAttemptEvidence());
    if (options?.partialSnapshot !== undefined) this.partialSnapshot = options.partialSnapshot;
  }
}

/** Consumers must check assertActive immediately before mutations, including after awaits. */
export type AgyCallbackContext = Readonly<{ signal: AbortSignal; assertActive: () => void; markOutputDelivered: () => void }>;

type BaseOptions = {
  scope?: InvocationScope;
  command?: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  stdin?: string;
  onStderr?: (chunk: string, context: AgyCallbackContext) => void | Promise<void>;
};

export type RunAgyRawProcessOptions = BaseOptions & {
  maxOutputBytes?: number;
  onStdout?: (chunk: string, context: AgyCallbackContext) => void | Promise<void>;
};
export type RunAgyRawProcessResult = {
  exitCode: number; stdout: string; stderr: string; evidence: AttemptEvidence;
};
export type RunAgyStreamProcessOptions = BaseOptions & {
  expectedModelId?: string;
  expectedConversationId?: string;
  onEvent?: (event: AgyStreamEvent, context: AgyCallbackContext) => void | Promise<void>;
};
export type RunAgyStreamProcessResult = {
  exitCode: number; snapshot: AgyStreamSnapshot; stderr: string; evidence: AttemptEvidence;
};

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function boundedTail(text: string, limit: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  let start = bytes.length - limit;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

function diagnosticRedactor(env: Readonly<NodeJS.ProcessEnv>): (value: string) => string {
  // Never wait for a second line to match a credential. It may arrive after a
  // callback, be withheld for size, or fall outside the retained tail.
  const fragments = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (!/token|password|secret|credential|api.?key|authorization/i.test(key) || !value || value.length < 4) continue;
    const parts = value.split(/\r?\n/).filter(Boolean);
    if (!parts.length) return () => "[redacted]";
    for (const part of parts) fragments.add(part);
  }
  let pendingBearer = false;
  return (line) => {
    const continuation = pendingBearer && /\S/.test(line);
    if (!pendingBearer || continuation) pendingBearer = /\bBearer\s*$/i.test(line);
    if (continuation) return "[redacted]";
    for (const fragment of fragments) {
      if (line.includes(fragment)) return "[redacted]";
    }
    return line.replace(/\bBearer\s+\S+/gi, "Bearer [redacted]");
  };
}

function processError(error: unknown, fallback: AgyProcessFailureKind = "protocol"): AgyProcessError {
  if (error instanceof AgyProcessError) return error;
  if (error instanceof InvocationScopeError) return new AgyProcessError(error.kind, error.message, { cause: error });
  return new AgyProcessError(fallback, fallback === "callback" ? "AGY callback failed" : "AGY process operation failed", { cause: error });
}

function streamProtocolDiagnostic(error: unknown): string {
  if (!(error instanceof AgyStreamProtocolError)) return "AGY emitted an invalid stream event";
  if (error.code === "malformed_event") {
    return `AGY emitted an invalid stream event: ${error.message}`;
  }
  return `AGY emitted an invalid stream event (${error.code})`;
}

async function boundedCallback(
  callback: (context: AgyCallbackContext) => void | Promise<void>,
  parent: AgyCallbackContext,
  deadline = Infinity,
): Promise<void> {
  parent.assertActive();
  const controller = new AbortController();
  const abort = (): void => controller.abort(new AgyProcessError("aborted", "AGY operation was aborted"));
  parent.signal.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const context: AgyCallbackContext = Object.freeze({
    signal: controller.signal,
    markOutputDelivered() { context.assertActive(); parent.markOutputDelivered(); },
    assertActive() {
      if (controller.signal.aborted) throw new AgyProcessError("callback", "AGY callback authority expired");
      parent.assertActive();
    },
  });
  try {
    await Promise.race([
      Promise.resolve().then(() => { context.assertActive(); return callback(context); }),
      new Promise<never>((_, reject) => {
        const remaining = deadline - performance.now();
        timer = setTimeout(() => {
          controller.abort(remaining <= AGY_PROCESS_LIMITS.callbackMs
            ? new AgyProcessError("timeout", "AGY invocation deadline expired")
            : new AgyProcessError("callback", "AGY callback exceeded its 1 second allowance"));
        }, Math.min(AGY_PROCESS_LIMITS.callbackMs, Math.ceil(remaining)));
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
    parent.signal.removeEventListener("abort", abort);
  }
}

type StreamConsumer = {
  consume: (chunk: string, context: AgyCallbackContext) => Promise<void>;
  finish: (context: AgyCallbackContext) => Promise<void>;
};

async function runBoundedProcess(
  options: RunAgyRawProcessOptions,
  evidence: AttemptEvidence,
  stream?: StreamConsumer,
): Promise<RunAgyRawProcessResult> {
  const operationStartedMonoMs = performance.now();
  let scope: InvocationScope;
  let deadline: number;
  let stdin: string | undefined;
  try {
    const timeoutMs = options.timeoutMs;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new AgyProcessError("timeout", "AGY process timeout must be finite and positive");
    }
    scope = options.scope ?? createInvocationScope({
      command: options.command ?? "", ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    deadline = Math.min(scope.deadlineMonoMs, operationStartedMonoMs + (timeoutMs ?? Infinity));
    scope.assertActive();
    stdin = options.stdin;
    if (stdin !== undefined && Buffer.byteLength(stdin) > AGY_PROCESS_LIMITS.promptBytes) {
      throw new AgyProcessError("output_limit", "AGY encoded stdin exceeds the 1 MiB prompt limit");
    }
    if (process.platform === "win32") {
      throw new AgyProcessError("spawn", "AGY process containment is not qualified on Windows");
    }
    if (options.maxOutputBytes !== undefined && (!Number.isSafeInteger(options.maxOutputBytes) || options.maxOutputBytes <= 0)) {
      throw new AgyProcessError("output_limit", "AGY output limit must be a positive safe integer");
    }
  } catch (error) {
    const failure = processError(error);
    throw new AgyProcessError(failure.kind, failure.message, { cause: failure.cause, evidence });
  }
  const redact = diagnosticRedactor(scope.env);
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  const lifecycle = new AbortController();
  let settled = false;
  let fatal: AgyProcessError | undefined;
  let stderr = "";
  let stdout = "";
  let warningWindow = "";
  let pendingDiagnostic = "";
  let oversized = false;
  let totalBytes = 0;
  let queuedBytes = 0;
  let streamsClosed = false;
  let forcedPipeClose = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let cleanupPromise: Promise<boolean> | undefined;
  let stopResolve!: () => void;
  const stopped = new Promise<void>((resolve) => { stopResolve = resolve; });
  const queue: Array<{ channel: "stdout" | "stderr"; text: string; bytes: number }> = [];
  let pumping: Promise<void> | undefined;
  const context: AgyCallbackContext = Object.freeze({
    signal: lifecycle.signal,
    markOutputDelivered() { context.assertActive(); evidence.deliveredOutput = true; },
    assertActive() {
      if (settled || lifecycle.signal.aborted) throw new AgyProcessError("aborted", "AGY callback owner was retired");
      scope.assertActive();
      if (performance.now() >= deadline) throw new AgyProcessError("timeout", "AGY invocation deadline expired");
    },
  });
  // This fact is set before spawn. Only a definite OS rejection may establish no-start.
  evidence.invocation = "possible";
  evidence.effects = "unknown";
  evidence.termination = { containment: "posix_process_group", cleanupComplete: false };
  let child: ReturnType<typeof spawn>;
  try {
    // Materialize caller inputs before the final fence. Their getters/iteration
    // may consume the narrower operation allowance while its scope stays live.
    const command = scope.command;
    const args = [...options.args];
    const spawnOptions = {
      cwd: scope.cwd, env: { ...scope.env }, shell: false, detached: true,
      stdio: "pipe" as const,
    };
    if (scope.assertCurrent) {
      // The child's abort handler and deadline timer don't exist until spawn.
      // Bound the last owner read by both the caller and the narrower process budget.
      await boundedCallback(scope.assertCurrent, { ...context, signal: scope.signal ?? context.signal }, deadline);
    }
    context.assertActive();
    // Intentional CLI-bridge capability: command is a resolved executable, argv is structured,
    // shell execution is disabled, and model/user prompt content is delivered only over stdin.
    child = spawn(command, args, spawnOptions);
  } catch (error) {
    evidence.invocation = "not_started";
    evidence.effects = "none_proven";
    const failure = processError(error, "spawn");
    evidence.termination = { containment: "not_started", cleanupComplete: true, hostReason: failure.kind };
    throw new AgyProcessError(failure.kind, failure.message, { cause: failure.cause, evidence });
  }
  const ownedGroupExists = (): boolean => {
    if (!child.pid) return false;
    try { process.kill(-child.pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
  };
  const signalGroup = (signal: NodeJS.Signals): void => {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); } catch { /* Existence/drain check decides cleanup truth. */ }
  };
  const beginCleanup = (): Promise<boolean> => {
    if (cleanupPromise) return cleanupPromise;
    const start = performance.now();
    evidence.termination.settlementDeadlineMonoMs = start + AGY_PROCESS_LIMITS.settlementMs;
    cleanupPromise = (async () => {
      signalGroup("SIGTERM");
      while (ownedGroupExists() && performance.now() < start + AGY_PROCESS_LIMITS.termGraceMs) await delay(20);
      if (ownedGroupExists()) signalGroup("SIGKILL");
      while (ownedGroupExists() && performance.now() < start + AGY_PROCESS_LIMITS.termGraceMs + AGY_PROCESS_LIMITS.killDrainMs) await delay(20);
      return !ownedGroupExists();
    })();
    stopResolve();
    return cleanupPromise;
  };
  const fail = (error: unknown, kind?: AgyProcessFailureKind): void => {
    if (!fatal) {
      fatal = processError(error, kind);
      evidence.termination.hostReason = fatal.kind;
      lifecycle.abort();
      queue.length = 0;
      queuedBytes = 0;
    }
    void beginCleanup();
  };
  const pump = (): void => {
    if (pumping) return;
    pumping = (async () => {
      while (!fatal && queue.length) {
        const entry = queue.shift()!;
        queuedBytes -= entry.bytes;
        context.assertActive();
        if (entry.channel === "stdout") {
          if (stream) await stream.consume(entry.text, context);
          else if (options.onStdout) await boundedCallback((ctx) => options.onStdout!(entry.text, ctx), context);
        } else if (options.onStderr) {
          await boundedCallback((ctx) => options.onStderr!(entry.text, ctx), context);
        }
      }
    })().catch((error) => fail(error, "callback")).finally(() => {
      pumping = undefined;
      if (!fatal && queue.length) pump();
    });
  };
  const enqueue = (channel: "stdout" | "stderr", text: string): void => {
    if (!text || fatal) return;
    const bytes = Buffer.byteLength(text);
    if (queuedBytes + bytes > AGY_PROCESS_LIMITS.queueBytes) {
      fail(new AgyProcessError("output_limit", "AGY delivery queue exceeds 2 MiB"));
      return;
    }
    queue.push({ channel, text, bytes });
    queuedBytes += bytes;
    pump();
  };
  // Redact before truncation. A suffix of an oversized line can contain part of a secret.
  const diagnostics = (text: string, flush = false): void => {
    const lines = text.split("\n");
    const last = lines.pop()!;
    let output = "";
    const append = (part: string, complete: boolean) => {
      pendingDiagnostic += part;
      oversized ||= Buffer.byteLength(pendingDiagnostic) > AGY_PROCESS_LIMITS.stderrBytes;
      // Keep only enough suffix to detect a dangling Bearer prefix on discarded lines.
      if (oversized) pendingDiagnostic = pendingDiagnostic.replace(/\s+/g, " ").slice(-8);
      if (!complete) return;
      const safe = redact(pendingDiagnostic);
      output += oversized ? "[oversized AGY diagnostic withheld]" : safe;
      pendingDiagnostic = "";
      oversized = false;
    };
    for (const line of lines) {
      append(line, true);
      output += "\n";
    }
    if (last || (flush && (pendingDiagnostic || oversized))) append(last, flush);
    if (output) {
      stderr = boundedTail(stderr + output, AGY_PROCESS_LIMITS.stderrBytes);
      if (options.onStderr) enqueue("stderr", output);
    }
  };
  const receive = (channel: "stdout" | "stderr", buffer: Buffer): void => {
    try {
      totalBytes += buffer.length;
      evidence.outputObserved = true;
      if (totalBytes > (options.maxOutputBytes ?? AGY_PROCESS_LIMITS.outputBytes)) {
        fail(new AgyProcessError("output_limit", "AGY process exceeded its combined output byte limit"));
        return;
      }
      const text = (channel === "stdout" ? stdoutDecoder : stderrDecoder).write(buffer);
      if (channel === "stderr") {
        warningWindow += text;
        if (/\b(?:timed[ -]?out|timeout\s+(?:reached|exceeded)|deadline\s+exceeded|execution\s+timeout)\b/i.test(warningWindow)) {
          evidence.terminal.nativeTimeout = true;
        }
        if (/\b(?:warning|warn|error|fatal|truncated|truncation)\b[: ]/i.test(warningWindow)) {
          evidence.terminal.nativeCriticalWarning = true;
        }
        warningWindow = boundedTail(warningWindow, 4_096);
        diagnostics(text);
      } else {
        if (!stream) stdout += text;
        if (stream || options.onStdout) enqueue(channel, text);
      }
    } catch (error) { fail(error); }
  };
  child.stdout!.on("data", (buffer: Buffer) => receive("stdout", buffer));
  child.stderr!.on("data", (buffer: Buffer) => receive("stderr", buffer));
  child.stdout!.on("error", (error) => fail(error));
  child.stderr!.on("error", (error) => fail(error));
  child.stdin!.on("error", (error: NodeJS.ErrnoException) => {
    if (stdin !== undefined) fail(new AgyProcessError("protocol", "AGY stdin delivery failed", { cause: error }));
  });
  child.once("spawn", () => {
    evidence.invocation = "started";
    try {
      context.assertActive();
      if (stdin !== undefined) child.stdin!.end(stdin, "utf8");
      else child.stdin!.end();
    } catch (error) { fail(error); }
  });
  child.once("error", (error) => {
    if (child.pid === undefined && evidence.invocation === "possible") {
      evidence.invocation = "not_started";
      evidence.effects = "none_proven";
      evidence.termination.containment = "not_started";
    }
    fail(new AgyProcessError("spawn", "failed to start AGY process", { cause: error }));
  });
  child.once("exit", (code, signal) => {
    exitCode = code;
    exitSignal = signal;
    if (code !== null) evidence.termination.exitCode = code;
    if (signal !== null) evidence.termination.signal = signal;
    void beginCleanup();
  });
  child.once("close", () => {
    streamsClosed = true;
    const outTail = stdoutDecoder.end();
    if (!stream) stdout += outTail;
    if (stream || options.onStdout) enqueue("stdout", outTail);
    diagnostics(stderrDecoder.end(), true);
  });
  const abort = (): void => fail(new AgyProcessError("aborted", "AGY process was aborted"));
  scope.signal?.addEventListener("abort", abort, { once: true });
  if (scope.signal?.aborted) abort();
  const deadlineTimer = setTimeout(() => fail(new AgyProcessError("timeout", "AGY process exceeded its invocation deadline")), Math.max(0, deadline - performance.now()));
  let ownerCheck: Promise<void> | undefined;
  const ownerTimer = setInterval(() => {
    if (fatal || ownerCheck) return;
    try { context.assertActive(); } catch (error) { fail(error); return; }
    if (scope.assertCurrent) ownerCheck = boundedCallback(async (ctx) => {
      await scope.assertCurrent!(); ctx.assertActive();
    }, context).catch((error) => fail(error)).finally(() => { ownerCheck = undefined; });
  }, 100);
  try {
    await stopped;
    clearInterval(ownerTimer);
    const groupClean = await beginCleanup();
    const settlementDeadline = evidence.termination.settlementDeadlineMonoMs!;
    const pipeDeadline = settlementDeadline - AGY_PROCESS_LIMITS.cleanupMs;
    while (!streamsClosed && performance.now() < pipeDeadline) await delay(10);
    if (!streamsClosed) {
      forcedPipeClose = true;
      fail(new AgyProcessError("cleanup", "AGY inherited pipes did not close within the process cleanup allowance"));
      child.stdout!.destroy(); child.stderr!.destroy(); child.stdin!.destroy();
    }
    while ((pumping || queue.length || ownerCheck) && performance.now() < settlementDeadline) await delay(5);
    if (pumping || queue.length || ownerCheck) fail(new AgyProcessError("cleanup", "AGY callbacks did not drain before settlement"));
    if (!fatal && stream) {
      let finishTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          stream.finish(context),
          new Promise<never>((_, reject) => {
            finishTimer = setTimeout(() => reject(new AgyProcessError("cleanup", "AGY final callback missed settlement deadline")), Math.max(0, settlementDeadline - performance.now()));
          }),
        ]).catch((error) => fail(error));
      } finally { if (finishTimer !== undefined) clearTimeout(finishTimer); }
    }
    evidence.termination.cleanupComplete = groupClean && streamsClosed && !forcedPipeClose && !pumping && queue.length === 0 && !ownerCheck;
    if (!groupClean) fail(new AgyProcessError("cleanup", "AGY process group termination could not be established"));
    if (fatal) throw new AgyProcessError(fatal.kind, fatal.message, { cause: fatal.cause, stderr, evidence });
    if (exitCode === null) throw new AgyProcessError("process_terminal_mismatch", `AGY process ended without numeric exit${exitSignal ? ` (${exitSignal})` : ""}`, { stderr, evidence });
    return { exitCode, stdout, stderr, evidence: snapshotAttemptEvidence(evidence) };
  } finally {
    settled = true;
    lifecycle.abort();
    clearTimeout(deadlineTimer); clearInterval(ownerTimer);
    scope.signal?.removeEventListener("abort", abort);
    child.stdin!.destroy(); child.stdout!.destroy(); child.stderr!.destroy();
  }
}

export async function runAgyRawProcess(options: RunAgyRawProcessOptions): Promise<RunAgyRawProcessResult> {
  return runBoundedProcess(options, createAttemptEvidence());
}

export async function runAgyStreamProcess(options: RunAgyStreamProcessOptions): Promise<RunAgyStreamProcessResult> {
  const evidence = createAttemptEvidence(options.expectedModelId);
  const accumulator = new AgyStreamAccumulator({
    ...(options.expectedModelId !== undefined ? { expectedModelId: options.expectedModelId } : {}),
    ...(options.expectedConversationId !== undefined ? { expectedConversationId: options.expectedConversationId } : {}),
  });
  let lineBuffer = "";
  let retainedStderr = "";
  const consumeLine = async (line: string, context: AgyCallbackContext): Promise<void> => {
    if (!line.trim()) return;
    context.assertActive();
    if (Buffer.byteLength(line) > AGY_PROCESS_LIMITS.eventBytes) throw new AgyProcessError("output_limit", "AGY stream event exceeds 1 MiB");
    let event: AgyStreamEvent;
    try { event = accumulator.consumeLine(line.replace(/\r$/, "")); }
    catch (error) { throw new AgyProcessError("protocol", streamProtocolDiagnostic(error), { cause: error }); }
    recordAgyUsage(evidence, event);
    if (event.event === "init") {
      evidence.acknowledgedModelId = event.init.model;
      evidence.conversationId = event.conversation_id;
      evidence.nativeIdentityVerified = options.expectedModelId !== undefined && event.init.model === options.expectedModelId;
    } else if (event.event === "step_update" && event.step_update.step_type === "tool") {
      evidence.effects = "observed_possible";
    } else if (event.event === "result") {
      evidence.terminal.nativeStatus = event.result.status;
      if (event.result.finished_reason === "print_timeout") evidence.terminal.nativeTimeout = true;
      evidence.terminal.deniedActions = event.result.denied_actions?.length ?? 0;
    }
    // A startup refusal has no conversation authority. Retain its observation
    // but do not dispatch it to the initialized runtime callback/binding path.
    if (options.onEvent && !(event.event === "result" && event.result.conversation_id === "")) {
      await boundedCallback((ctx) => options.onEvent!(event, ctx), context);
    }
  };
  try {
    const result = await runBoundedProcess(options, evidence, {
      async consume(chunk, context) {
        lineBuffer += chunk;
        for (;;) {
          const index = lineBuffer.indexOf("\n");
          if (index < 0) break;
          const line = lineBuffer.slice(0, index);
          lineBuffer = lineBuffer.slice(index + 1);
          await consumeLine(line, context);
        }
        if (Buffer.byteLength(lineBuffer) > AGY_PROCESS_LIMITS.eventBytes) throw new AgyProcessError("output_limit", "AGY unterminated stream event exceeds 1 MiB");
      },
      async finish(context) {
        if (lineBuffer.trim()) await consumeLine(lineBuffer, context);
        lineBuffer = "";
      },
    });
    retainedStderr = result.stderr;
    const startupFailure = accumulator.finalizeStartupFailure();
    if (startupFailure) {
      if (result.exitCode === 0) {
        throw new AgyProcessError("process_terminal_mismatch", "AGY startup ERROR contradicts process exit zero");
      }
      // Only the fixed category is propagated; stderr may name a private carrier.
      retainedStderr = "";
      evidence.terminal.protocolComplete = true;
      evidence.terminal.nativeStartupError = startupFailure.error === "unknown agent" ? "unknown_agent" : "other";
      throw new AgyProcessError("protocol", "AGY reported a native startup failure");
    }
    let snapshot: AgyStreamSnapshot;
    try { snapshot = accumulator.finalize(); }
    catch (cause) { throw new AgyProcessError("protocol", "AGY stream did not complete its required terminal contract", { cause }); }
    evidence.terminal.protocolComplete = true;
    const terminalSuccess = snapshot.result.status === "SUCCESS" && snapshot.result.finished_reason === undefined;
    if (terminalSuccess && result.exitCode !== 0) {
      throw new AgyProcessError(
        "process_terminal_mismatch",
        `AGY process exit ${result.exitCode} contradicts terminal status ${snapshot.result.status}`,
      );
    }
    // Current AGY can report a structured ERROR/INVALID result while exiting
    // zero. Preserve the native terminal status as authoritative failure
    // evidence; exit zero must never promote it to success.
    if (evidence.terminal.nativeTimeout) throw new AgyProcessError("native_timeout", "AGY reported native timeout or truncation despite its terminal status");
    if (snapshot.result.finished_reason === "interrupted") {
      throw new AgyProcessError("aborted", "AGY reported finished_reason interrupted; available output is partial");
    }
    if (snapshot.result.finished_reason === "error") {
      const diagnostic = snapshot.result.error?.trim();
      throw new AgyProcessError("protocol", `AGY reported finished_reason error${diagnostic ? `: ${diagnostic}` : ""}`);
    }
    if (evidence.terminal.nativeCriticalWarning) throw new AgyProcessError("protocol", "AGY reported an unrecognized critical diagnostic; completed success is unproven");
    return { exitCode: result.exitCode, snapshot, stderr: result.stderr, evidence: snapshotAttemptEvidence(evidence) };
  } catch (error) {
    const partialSnapshot = accumulator.partialSnapshot();
    recordSnapshotAccounting(evidence, partialSnapshot);
    if (partialSnapshot.init?.model !== undefined) evidence.acknowledgedModelId = partialSnapshot.init.model;
    if (partialSnapshot.conversationId !== undefined) evidence.conversationId = partialSnapshot.conversationId;
    if (partialSnapshot.result !== undefined) {
      evidence.terminal.nativeStatus = partialSnapshot.result.status;
      if (partialSnapshot.result.finished_reason === "print_timeout") evidence.terminal.nativeTimeout = true;
      evidence.terminal.deniedActions = partialSnapshot.result.denied_actions?.length ?? 0;
    }
    const failure = processError(error);
    throw new AgyProcessError(failure.kind, failure.message, {
      cause: failure.cause, stderr: failure.stderr || retainedStderr, evidence, partialSnapshot,
    });
  }
}
