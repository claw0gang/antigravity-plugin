import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSourceSessionBindings, createSourceSessionRuntime, sourceHostContracts, sourceSessionMutation } from "./fixtures/host-contracts.ts";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { parseAgyPrintTimeoutMs, resolveAntigravityPluginConfig } from "../src/config.ts";
import { runAntigravityAttempt } from "../src/harness/run-attempt.ts";
import { AntigravitySessionBindings, type AntigravitySessionRuntime } from "../src/harness/session-bindings.ts";
import { createAntigravitySessionRuntime } from "../src/host/session-runtime.ts";

// These subprocesses simulate AGY. No native AGY binary, credentials or inference.
const help = "--input-format stream-json\n--output-format stream-json\n--model ID\n--conversation ID\n--print-timeout DURATION\n--sandbox\n--project NAME\n--new-project\n--add-dir DIR\n--agent NAME\n--mode MODE\n--log-file PATH\n--dangerously-skip-permissions";
const model = "new-opaque-model/effort.v7";

async function fixture(mode = "success", version = "1.5.25") {
  const root = await mkdtemp(join(tmpdir(), "agy-attempt-"));
  const command = join(root, "fake-agy.cjs");
  const calls = join(root, "calls.jsonl");
  const effect = join(root, "effect");
  const discovery = join(root, "discovery");
  const prompt = join(root, "prompt");
  const startupError = mode === "startup-error"
    ? (await readFile(new URL("./fixtures/agy/1.5.26/startup-error.ndjson", import.meta.url), "utf8")).trim()
    : "";
  await writeFile(command, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({args,cwd:process.cwd(),prepared:process.env.AGY_TEST_PREPARED,scrub:process.env.AGY_TEST_SCRUB})+'\n');
async function main() {
  if(args[0]==='--version') { console.log(${JSON.stringify(version)}); return; }
  if(args[0]==='--help') { console.log(${JSON.stringify(help)}); return; }
  if(args.includes('models')) {
    fs.writeFileSync(${JSON.stringify(discovery)},'started');
    if(${JSON.stringify(mode)}==='slow-discovery') { setInterval(()=>{},1000); return; }
    console.log(JSON.stringify({models:[{id:${JSON.stringify(model)},name:'New model',future_field:true}]})); return;
  }
  process.stdin.setEncoding('utf8'); let input=''; for await(const chunk of process.stdin) input+=chunk;
  fs.writeFileSync(${JSON.stringify(prompt)},input);
  if(${JSON.stringify(mode)}==='startup-error') {
    console.log(${JSON.stringify(startupError)});
    console.error('error: unknown agent fixture-missing'); process.exitCode=1; return;
  }
  fs.writeFileSync(${JSON.stringify(effect)},'native side effect');
  if(${JSON.stringify(mode)}==='effect-malformed') { console.log('{malformed'); return; }
  if(${JSON.stringify(mode)}==='poll-before-init' && !args.includes('--conversation')) {
    while(!fs.existsSync(${JSON.stringify(join(root, "allow-init"))})) await new Promise(resolve => setTimeout(resolve, 5));
  }
  const id='native-conversation';
  console.log(JSON.stringify({event:'init',conversation_id:id,init:{cwd:process.cwd(),tools:[],permission_mode:'request-review',model:${JSON.stringify(mode)}==='wrong-model'?'wrong':${JSON.stringify(model)}}}));
  if(${JSON.stringify(mode)}==='slow-init') { setInterval(()=>{},1000); return; }
  if(${JSON.stringify(mode)}==='tool-progress') {
    for(const state of ['ACTIVE','ACTIVE','DONE']) console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:id,step_index:1,state,step_type:'tool',tool_name:'read'}}));
  }
  if(${JSON.stringify(mode)}==='fragments' || ${JSON.stringify(mode)}==='partial-malformed') {
    for(const [state,text_delta] of [['ACTIVE','alpha '],['ACTIVE','beta '],['DONE','gamma']]) console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:id,step_index:1,state,step_type:'agent_response',text_delta}}));
  }
  if(${JSON.stringify(mode)}==='partial-malformed') { console.log('{malformed'); return; }
  if(${JSON.stringify(mode)}==='native-timeout') process.stderr.write('Warning: print timeout reached; response truncated\n');
  console.log(JSON.stringify({event:'result',result:{conversation_id:id,status:'SUCCESS',response:${JSON.stringify(mode)}==='fragments'?'alpha beta gamma':'done',duration_seconds:0.1,num_turns:1,usage:{input_tokens:1,output_tokens:1,thinking_tokens:0,cache_read_tokens:0,total_tokens:2}}}));
}
main().catch(()=>{process.exitCode=1;});
`.replaceAll("+'\n'", "+'\\n'").replace("truncated\n'", "truncated\\n'"), { mode: 0o700 });
  return { root, command, calls, effect, discovery, prompt, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function attempt(root: string, extra: Record<string, unknown> = {}): AgentHarnessAttemptParamsV2 {
  return {
    sessionId: "host-session", sessionKey: "agent:test:source", agentId: "test",
    sessionTarget: { sessionKey: "agent:test:source", agentId: "test", storePath: join(root, "SIMULATED-session-store.json") },
    modelId: model, model: { contextWindow: 32_768 }, thinkLevel: "high",
    prompt: "task", workspaceDir: root, cwd: root, timeoutMs: 8_000,
    // Frozen OpenClaw supplies the wrapper even without a preview consumer.
    onPartialReply: async () => false,
    hostCapabilities: {
      assertActive() {},
      preparedEnvironment() { return { credentialScrubEnv: { AGY_TEST_SCRUB: "" }, localIdentityEnv: { AGY_TEST_PREPARED: "prepared" }, managedLocalIdentity: false }; },
    },
    ...extra,
  } as unknown as AgentHarnessAttemptParamsV2;
}

function bindings(onBind: () => Promise<void> = async () => {}): AntigravitySessionBindings {
  return createSourceSessionBindings({ sessionId: "host-session", sessionKey: "agent:test:source" }, onBind);
}

async function exists(path: string) { return access(path).then(() => true, () => false); }
async function waitFor(path: string) {
  for (let i = 0; i < 300; i++) { if (await exists(path)) return; await new Promise((resolve) => setTimeout(resolve, 10)); }
  throw new Error("fixture marker never appeared");
}

test("host-owned execution requirement rejects before any native process or discovery", async () => {
  const mock = await fixture();
  try {
    const request = attempt(mock.root);
    const hostCapabilities = {
      ...request.hostCapabilities,
      preparedEnvironment() {
        return { credentialScrubEnv: {}, localIdentityEnv: {}, managedLocalIdentity: true, hostExecutionRequired: true as const };
      },
    };
    const result = await runAntigravityAttempt({
      hostContracts: sourceHostContracts(), attempt: { ...request, hostCapabilities },
      pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings(),
    });
    assert.equal(result.terminal.kind, "failed");
    assert.match(result.assistantTexts?.join("\n") ?? "", /host-owned execution tools/u);
    assert.equal(await exists(mock.calls), false);
    assert.equal(await exists(mock.discovery), false);
  } finally { await mock.cleanup(); }
});

test("pre-abort and expired budget launch no preflight, discovery or inference", async () => {
  const mock = await fixture();
  try {
    const controller = new AbortController(); controller.abort();
    for (const extra of [{ abortSignal: controller.signal }, { timeoutMs: 0 }]) {
      const result = await runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: attempt(mock.root, extra), pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings() });
      assert.equal(await exists(mock.calls), false);
      assert.equal(result.antigravityEvidence.invocation, "not_started");
      assert.equal(result.currentAttemptReplayMetadata?.replaySafe, true);
    }
  } finally { await mock.cleanup(); }
});

test("missing prepared host environment fails before any subprocess", async () => {
  const mock = await fixture();
  try {
    const result = await runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: attempt(mock.root, { hostCapabilities: { assertActive() {} } }), pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings() });
    assert.equal(await exists(mock.calls), false);
    assert.equal(result.terminal.kind, "failed");
    assert.equal(result.antigravityEvidence.invocation, "not_started");
  } finally { await mock.cleanup(); }
});

test("native timeout config gives one finite shared budget", () => {
  assert.equal(parseAgyPrintTimeoutMs("30m"), 1_800_000);
  assert.equal(parseAgyPrintTimeoutMs("0.5s"), 500);
  for (const printTimeout of ["0s", "-1s", "Infinity", "1e9h", "999999999999999h", "30"]) {
    assert.throws(() => resolveAntigravityPluginConfig({ printTimeout }));
  }
});

test("discovery and execution preserve cwd, prepared environment, project and exact ID; large prompt is stdin only", async () => {
  const mock = await fixture();
  const prior = process.env.AGY_TEST_SCRUB;
  process.env.AGY_TEST_SCRUB = "ambient-test-secret";
  try {
    const prompt = 'large " task\n🚀'.repeat(18_000);
    const result = await runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: attempt(mock.root, { prompt }), pluginConfig: resolveAntigravityPluginConfig({ command: mock.command, project: "task-project" }), sessionBindings: bindings() });
    assert.equal(result.terminal.kind, "ok", result.assistantTexts?.join("\n"));
    const calls = (await readFile(mock.calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(calls.length, 4);
    for (const call of calls) { assert.equal(call.cwd, mock.root); assert.equal(call.prepared, "prepared"); assert.equal(call.scrub, ""); assert.ok(!call.args.includes(prompt)); }
    const runtime = calls[3].args;
    assert.equal(runtime[runtime.indexOf("--model") + 1], model);
    assert.equal(runtime[runtime.indexOf("--project") + 1], "task-project");
    assert.equal(runtime.includes("--effort"), false);
    const input = await readFile(mock.prompt, "utf8");
    assert.equal(input.split("\n").length, 2);
    assert.equal(JSON.parse(input).message.content === prompt, true, "single stdin frame must retain every prompt character");
    assert.equal(result.currentAttemptReplayMetadata?.replaySafe, false);
  } finally { if (prior === undefined) delete process.env.AGY_TEST_SCRUB; else process.env.AGY_TEST_SCRUB = prior; await mock.cleanup(); }
});

test("an older CLI can start a fresh turn but a bound resume stops at version discovery", async () => {
  const mock = await fixture("success", "1.5.19");
  try {
    const sessionBindings = bindings();
    const request = attempt(mock.root);
    const options = { hostContracts: sourceHostContracts(), attempt: request, sessionBindings,
      pluginConfig: resolveAntigravityPluginConfig({ command: mock.command, project: "task-project" }) };
    assert.equal((await runAntigravityAttempt(options)).terminal.kind, "ok");
    assert.ok(request.sessionKey);
    const owner = { agentId: "test", storePath: join(mock.root, "SIMULATED-session-store.json"),
      openclawSessionId: request.sessionId, openclawSessionKey: request.sessionKey };
    const binding = await sessionBindings.resolve(owner);
    assert.equal(binding?.conversationId, "native-conversation");
    const firstCalls = await readFile(mock.calls, "utf8");

    const resumed = await runAntigravityAttempt(options);
    assert.equal(resumed.terminal.kind, "failed");
    assert.equal(resumed.antigravityEvidence.invocation, "not_started");
    assert.deepEqual(await sessionBindings.resolve(owner), binding);
    const allCalls = await readFile(mock.calls, "utf8");
    assert.ok(allCalls.startsWith(firstCalls));
    assert.deepEqual(JSON.parse(allCalls.slice(firstCalls.length)).args, ["--version"]);
  } finally { await mock.cleanup(); }
});

for (const foreignWrite of [false, true]) test(foreignWrite
  ? "a foreign row change during the owner poll revokes the queued init bind"
  : "a fresh binding cannot invalidate its own in-flight owner poll or the subsequent exact resume", async () => {
  const mock = await fixture("poll-before-init");
  const request = attempt(mock.root);
  const sessionKey = request.sessionKey!;
  const { runtime, rows } = createSourceSessionRuntime([{ sessionKey, sessionId: request.sessionId }]);
  let release!: () => void;
  const selected = new Promise<void>(resolve => { release = resolve; });
  let phase: "armed" | "poll" | "init" = "armed";
  const adapter = createAntigravitySessionRuntime({
    ...runtime,
    async getSessionEntryAsync(params) {
      const snapshot = await runtime.getSessionEntryAsync(params);
      if (phase === "armed" && existsSync(mock.effect)) {
        // The fake CLI waits for this poll's full snapshot before sending init.
        phase = "poll";
        await writeFile(join(mock.root, "allow-init"), "");
        await selected;
      } else if (phase === "poll") {
        // The stream's init check has now entered. Let its in-memory host
        // operations run before the poll's selected-entry callback resumes.
        phase = "init";
        setImmediate(() => {
          if (foreignWrite) rows.get(sessionKey)!.pluginExtensions!.other = { revision: "changed" };
          release();
        });
      }
      return snapshot;
    },
    async withSessionEntriesAsync(params, consume) {
      const store = params.stores[0]!;
      const entry = await runtime.getSessionEntryAsync({ agentId: store.agentId, sessionKey });
      return consume(entry ? [{ agentId: store.agentId, storePath: store.storePath, sessionKey, entry }] : []);
    },
  });
  const sessionBindings = new AntigravitySessionBindings(adapter, { atomicMutation: sourceSessionMutation });
  const options = { hostContracts: sourceHostContracts(), attempt: request, sessionBindings,
    pluginConfig: resolveAntigravityPluginConfig({ command: mock.command, project: "task-project" }) };
  try {
    if (foreignWrite) {
      const result = await runAntigravityAttempt(options);
      assert.equal(result.terminal.kind, "failed");
      assert.match(result.antigravityOutcome.explanation!, /snapshot is stale; fields=pluginExtensions/);
      assert.equal(rows.get(sessionKey)!.pluginExtensions!.antigravity!.binding, undefined);
      assert.deepEqual(rows.get(sessionKey)!.pluginExtensions!.other, { revision: "changed" });
      return;
    }
    for (let turn = 0; turn < 2; turn++) {
      const result = await runAntigravityAttempt(options);
      assert.equal(result.terminal.kind, "ok", result.antigravityOutcome.explanation);
      assert.deepEqual(result.assistantTexts, ["done"]);
      await result.antigravityDeliveryGuard!();
    }
    assert.equal(phase, "init");
    const calls = (await readFile(mock.calls, "utf8")).trim().split("\n").map(line => JSON.parse(line).args as string[]);
    const streams = calls.filter(args => args.includes("--input-format"));
    assert.equal(streams.length, 2);
    assert.ok(!streams[0]!.includes("--conversation"));
    assert.equal(streams[1]![streams[1]!.indexOf("--conversation") + 1], "native-conversation");
  } finally { release(); await mock.cleanup(); }
});

for (const phase of ["claim", "bind"] as const) {
  test(`settlement drains a committed ${phase} receipt after the caller stops waiting`, async () => {
    const mock = await fixture();
    try {
      const controller = new AbortController();
      const request = attempt(mock.root, { abortSignal: controller.signal });
      const sessionKey = request.sessionKey!;
      const { runtime, rows } = createSourceSessionRuntime([{ sessionKey, sessionId: request.sessionId }]);
      const patch = runtime.prepareSessionEntryPatch.bind(runtime);
      let writes = 0;
      runtime.prepareSessionEntryPatch = async (params) => {
        const receipt = await patch(params);
        if (++writes === (phase === "claim" ? 1 : 2)) {
          if (phase === "bind") controller.abort();
          // Cross the claim timeout or let the aborted stream detach its init callback.
          await new Promise((resolve) => setTimeout(resolve, phase === "claim" ? 1150 : 250));
        }
        return receipt;
      };
      const result = await runAntigravityAttempt({
        hostContracts: sourceHostContracts(), attempt: request,
        pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }),
        sessionBindings: new AntigravitySessionBindings(runtime, { atomicMutation: sourceSessionMutation }),
      });
      assert.equal(result.terminal.kind, phase === "claim" ? "timeout" : "aborted");
      assert.equal(writes, phase === "claim" ? 2 : 3);
      const state = rows.get(sessionKey)?.pluginExtensions?.antigravity;
      assert.equal(state?.activeAttempt, undefined);
      if (phase === "claim") assert.equal(await exists(mock.calls), false);
      else assert.equal((state?.binding as { conversationId: string }).conversationId, "native-conversation");
    } finally { await mock.cleanup(); }
  });
}

test("cancel during scoped discovery prevents inference and prompt submission", async () => {
  const mock = await fixture("slow-discovery");
  try {
    const controller = new AbortController();
    let notified = 0;
    const pending = runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: attempt(mock.root, { abortSignal: controller.signal, onAttemptAbort() { notified++; } }), pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings() });
    await waitFor(mock.discovery); controller.abort();
    const result = await pending;
    assert.equal(await exists(mock.effect), false); assert.equal(await exists(mock.prompt), false);
    assert.equal(result.antigravityEvidence.invocation, "not_started");
    assert.equal(result.currentAttemptReplayMetadata?.replaySafe, true);
    assert.equal(result.terminal.kind, "aborted");
    assert.equal(notified, 1);
  } finally { await mock.cleanup(); }
});

test("inventory deadline retains timeout attribution and notification without inference", async () => {
  const mock = await fixture("slow-discovery");
  try {
    let notified = 0;
    const result = await runAntigravityAttempt({ hostContracts: sourceHostContracts(),
      attempt: attempt(mock.root, { timeoutMs: 1500, onAttemptTimeout() { notified++; } }),
      pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings() });
    assert.equal(await exists(mock.discovery), true);
    assert.equal(await exists(mock.effect), false);
    assert.equal(await exists(mock.prompt), false);
    assert.equal(result.antigravityEvidence.invocation, "not_started");
    assert.equal(result.terminal.kind, "timeout");
    assert.equal(notified, 1);
    assert.equal(result.currentAttemptReplayMetadata?.replaySafe, true);
  } finally { await mock.cleanup(); }
});

test("marker effect before corrupt telemetry is unsafe with zero parsed tool events", async () => {
  const mock = await fixture("effect-malformed");
  try {
    const result = await runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: attempt(mock.root), pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings() });
    assert.equal(await readFile(mock.effect, "utf8"), "native side effect");
    assert.equal(result.terminal.kind, "failed"); assert.equal(result.toolMetas?.length, 0);
    assert.notEqual(result.antigravityEvidence.invocation, "not_started");
    assert.equal(result.antigravityEvidence.effects, "unknown");
    assert.equal(result.currentAttemptReplayMetadata?.replaySafe, false);
  } finally { await mock.cleanup(); }
});

test("native startup refusal reaches the terminal consumer without binding or completed assistant", async () => {
  const mock = await fixture("startup-error");
  let writes = 0;
  try {
    const result = await runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: attempt(mock.root),
      pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings(async () => { writes++; }) });
    assert.equal(result.terminal.kind, "failed");
    assert.equal(result.antigravityEvidence.terminal.nativeStartupError, "unknown_agent");
    assert.equal(result.antigravityEvidence.terminal.nativeStatus, "ERROR");
    assert.equal(result.antigravityEvidence.termination.exitCode, 1);
    assert.equal(result.antigravityEvidence.conversationId, undefined);
    assert.equal(result.antigravityEvidence.deliveredOutput, false);
    assert.equal(result.currentAttemptCompletedAssistant, undefined);
    assert.equal(result.currentAttemptReplayMetadata?.replaySafe, false);
    assert.equal(writes, 0);
    assert.equal(await exists(mock.effect), false);
    assert.match(result.assistantTexts?.join("\n") ?? "", /nativeStartupError=unknown_agent/);
    assert.doesNotMatch(result.assistantTexts?.join("\n") ?? "", /fixture-missing/);
  } finally { await mock.cleanup(); }
});

test("wrong model acknowledgement cannot bind a native conversation", async () => {
  const mock = await fixture("wrong-model"); let writes = 0;
  try {
    const result = await runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: attempt(mock.root), pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings(async () => { writes++; }) });
    assert.equal(await exists(mock.effect), true); assert.equal(writes, 0);
    assert.equal(result.antigravityEvidence.nativeIdentityVerified, false);
    assert.equal(result.currentAttemptReplayMetadata?.replaySafe, false);
    assert.equal(result.terminal.kind, "failed");
  } finally { await mock.cleanup(); }
});

test("ordinary execution returns final text without granting unfenced preview mutation authority", async () => {
  const mock = await fixture("fragments");
  const before = join(mock.root, "callback-before");
  const after = join(mock.root, "callback-after");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  // Deliberately uncooperative: it never checks a signal or callback context.
  // Its actual sink mutates both before and after an asynchronous suspension.
  const onPartialReply = async () => {
    await writeFile(before, "delivered");
    await gate;
    await writeFile(after, "late mutation");
  };
  try {
    const result = await runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: attempt(mock.root, { onPartialReply }), pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings() });
    assert.equal(result.terminal.kind, "ok", result.assistantTexts?.join("\n"));
    assert.deepEqual(result.assistantTexts, ["alpha beta gamma"]);
    assert.equal(result.antigravityEvidence.invocation, "started");
    assert.equal(result.antigravityEvidence.deliveredOutput, false);
    assert.equal(result.currentAttemptReplayMetadata?.replaySafe, false);
    assert.equal(await exists(mock.calls), true);
    assert.equal(await readFile(mock.effect, "utf8"), "native side effect");
    assert.equal(await exists(before), false);
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(await exists(after), false, "no host sink can resume after settlement");
    // Positive control proves the same unguarded callback really can mutate.
    await onPartialReply();
    assert.equal(await readFile(before, "utf8"), "delivered");
    assert.equal(await readFile(after, "utf8"), "late mutation");
  } finally { release(); await mock.cleanup(); }
});

test("with the ordinary host callback, ACTIVE and DONE fragments reconcile once in the final response", async () => {
  const mock = await fixture("fragments");
  try {
    const result = await runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: attempt(mock.root), pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings() });
    assert.deepEqual(result.assistantTexts, ["alpha beta gamma"]);
    assert.equal(result.antigravityEvidence.outputObserved, true);
    assert.equal(result.antigravityEvidence.deliveredOutput, false);
  } finally { await mock.cleanup(); }
});

test("partial output survives malformed telemetry without completed success", async () => {
  const mock = await fixture("partial-malformed");
  try {
    const result = await runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: attempt(mock.root), pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings() });
    assert.deepEqual(result.assistantTexts, ["alpha beta gamma", result.antigravityOutcome.explanation]);
    assert.equal(result.antigravityOutcome.kind, "partial");
    assert.match(result.antigravityOutcome.explanation!, /ANTIGRAVITY:.*(?:Partial|Timeout).*partial/su);
    assert.equal(result.currentAttemptCompletedAssistant, undefined);
    assert.equal(result.terminal.kind, "failed");
  } finally { await mock.cleanup(); }
});

test("native timeout warning survives exit zero and SUCCESS without completed success", async () => {
  const mock = await fixture("native-timeout");
  try {
    const result = await runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: attempt(mock.root), pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings() });
    assert.equal(result.antigravityEvidence.terminal.nativeStatus, "SUCCESS");
    assert.equal(result.antigravityEvidence.terminal.nativeTimeout, true);
    assert.notEqual(result.terminal.kind, "ok");
    assert.deepEqual(result.assistantTexts, ["done", result.antigravityOutcome.explanation]);
    assert.equal(result.antigravityOutcome.kind, "timeout");
    assert.match(result.antigravityOutcome.explanation!, /ANTIGRAVITY:.*(?:Partial|Timeout).*partial/su);
    assert.equal(result.currentAttemptCompletedAssistant, undefined);
  } finally { await mock.cleanup(); }
});

test("tool progress subscriber failures cannot discard a completed native turn", async () => {
  const mock = await fixture("tool-progress");
  try {
    const phases: string[] = [];
    let observed = 0;
    const request = attempt(mock.root, {
      onAgentEvent(event: { data: { phase: string } }) {
        phases.push(event.data.phase);
        if (event.data.phase === "start") throw new Error("subscriber threw");
        if (event.data.phase === "update") return Promise.reject(new Error("subscriber rejected"));
        return new Promise<void>(() => {});
      },
      observeToolTerminal() { observed++; },
    });
    const options = { hostContracts: sourceHostContracts(), attempt: request, sessionBindings: bindings(),
      pluginConfig: resolveAntigravityPluginConfig({ command: mock.command, project: "task-project" }) };
    const result = await runAntigravityAttempt(options);
    assert.equal(result.terminal.kind, "ok", result.antigravityOutcome.explanation);
    assert.deepEqual(result.assistantTexts, ["done"]);
    assert.deepEqual(phases, ["start", "update", "result"]);
    assert.equal(observed, 1);
    assert.equal(result.currentAttemptReplayMetadata?.replaySafe, false);
    // A failed authoritative tool observation still fails the resumed turn.
    const refused = await runAntigravityAttempt({ ...options, attempt: {
      ...request, observeToolTerminal() { throw new Error("terminal owner rejected"); },
    } });
    assert.equal(refused.terminal.kind, "failed");
    assert.deepEqual(phases.slice(3), ["start", "update"]);
    assert.equal(refused.currentAttemptReplayMetadata?.replaySafe, false);
  } finally { await mock.cleanup(); }
});

test("native aggregate counters never enter the host per-call token reporter", async () => {
  const mock = await fixture();
  try {
    const request = attempt(mock.root);
    let reports = 0;
    const hostCapabilities = { ...request.hostCapabilities, reportOutputTokens() { reports++; } };
    const result = await runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: { ...request, hostCapabilities }, pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings() });
    assert.equal(reports, 0);
    assert.equal(result.terminal.kind, "ok", result.assistantTexts?.join("\n"));
    assert.equal(result.antigravityEvidence.accounting.scope, "unknown");
    assert.equal(result.antigravityEvidence.accounting.raw?.output_tokens, 1);
    assert.deepEqual(result.assistantTexts, ["done"]);
    assert.equal(result.antigravityEvidence.terminal.nativeStatus, "SUCCESS");
    assert.equal(result.currentAttemptReplayMetadata?.replaySafe, false);
    assert.deepEqual(result.attemptUsage, { contextUsage: { state: "unavailable" } });
    assert.equal(result.currentAttemptCompletedAssistant?.provider, "antigravity");
    assert.equal(result.currentAttemptCompletedAssistant?.model, "new-opaque-model/effort.v7");
    assert.deepEqual(result.currentAttemptCompletedAssistant?.usage, {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
  } finally { await mock.cleanup(); }
});

test("throwing timeout notification cannot skip returned evidence or bounded cleanup", async () => {
  const mock = await fixture("native-timeout");
  try {
    const result = await runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: attempt(mock.root, { onAttemptTimeout() { throw new Error("notification failed"); } }), pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: bindings() });
    assert.equal(result.antigravityEvidence.terminal.nativeTimeout, true);
    assert.equal(result.antigravityEvidence.termination.cleanupComplete, true);
    assert.deepEqual(result.assistantTexts, ["done", result.antigravityOutcome.explanation]);
    assert.equal(result.antigravityOutcome.kind, "timeout");
    assert.match(result.antigravityOutcome.explanation!, /ANTIGRAVITY:.*(?:Partial|Timeout).*partial/su);
  } finally { await mock.cleanup(); }
});

test("a delayed host update checks the retired callback before mutating session state", async () => {
  const mock = await fixture("slow-init");
  let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; });
  let lateError: unknown; let writes = 0;
  let entry: { sessionId: string; lifecycleRevision: string; pluginExtensions?: Record<string, Record<string, unknown>> } = {
    sessionId: "host-session", lifecycleRevision: "SIMULATED:lifecycle-v1",
  };
  const runtime = {
    async getSessionEntryAsync() { return structuredClone(entry); }, async listSessionEntriesAsync() { return []; },
    async withCurrentSessionEntry<T>(_params: unknown, consume: (value: typeof entry) => T) {
      return consume(structuredClone(entry));
    },
    async prepareSessionEntryPatch({ prepare, authority }: {
      prepare: (value: typeof entry) => Partial<typeof entry> | null | Promise<Partial<typeof entry> | null>;
      authority?: { kind: "host"; assertCurrent: () => void } | { kind: "source"; source: () => void };
    }) {
      const patch = await prepare(structuredClone(entry));
      const bindingCommit = Boolean(patch?.pluginExtensions?.antigravity?.binding);
      if (bindingCommit) { entered(); await gate; }
      try {
        if (authority?.kind === "source") authority.source();
        else authority?.assertCurrent();
        if (patch) { entry = { ...entry, ...patch }; if (bindingCommit) writes++; }
        return structuredClone(entry);
      } catch (error) { lateError = error; throw error; }
    },
  } as unknown as AntigravitySessionRuntime;
  try {
    const pending = runAntigravityAttempt({ hostContracts: sourceHostContracts(), attempt: attempt(mock.root, { timeoutMs: 1_000 }), pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }), sessionBindings: new AntigravitySessionBindings(runtime, { atomicMutation: sourceSessionMutation }) });
    await started;
    const result = await pending;
    assert.notEqual(result.terminal.kind, "ok"); assert.equal(writes, 0);
    release(); await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(writes, 0); assert.ok(lateError instanceof Error);
    assert.equal(result.currentAttemptReplayMetadata?.replaySafe, false);
  } finally { release(); await mock.cleanup(); }
});


test("foreign generation replacement or deletion behind a stale full read prevents native launch", async () => {
  const mock = await fixture();
  try {
    for (const deleted of [false, true]) {
      let reads = 0, preparations = 0, previews = 0;
      const stale = { sessionId: "host-session", lifecycleRevision: "generation-old" };
      const adapter = createAntigravitySessionRuntime({
        async getSessionEntryAsync() { reads++; return structuredClone(stale); },
        async listSessionEntriesAsync() { throw new Error("metadata listing cannot grant authority"); },
        async withSessionEntriesAsync(params, consume) {
          const store = params.stores[0]!;
          return consume(deleted ? [] : [{ agentId: store.agentId, storePath: store.storePath,
            sessionKey: store.sessionKeys[0]!, entry: { ...stale, lifecycleRevision: "generation-new" } }]);
        },
        async prepareSessionEntryPatch() { preparations++; throw new Error("stale selection cannot prepare"); },
      });
      const result = await runAntigravityAttempt({
        hostContracts: sourceHostContracts({ preview: { evidence: "SIMULATED stale-output sink", publish() { previews++; } } }),
        attempt: attempt(mock.root), pluginConfig: resolveAntigravityPluginConfig({ command: mock.command }),
        sessionBindings: new AntigravitySessionBindings(adapter, { atomicMutation: sourceSessionMutation }),
      });
      assert.equal(result.terminal.kind, "failed");
      assert.match(result.assistantTexts.join("\n"), /snapshot is stale/);
      assert.equal(result.antigravityEvidence.invocation, "not_started");
      assert.equal(await exists(mock.calls), false);
      assert.equal(reads, 1);
      assert.equal(preparations, 0);
      assert.equal(previews, 0);
    }
  } finally { await mock.cleanup(); }
});

test("incompatible native permissions reject resume before discovery, prompt submission or process launch", async () => {
  const mock = await fixture();
  try {
    // Absent and system/control-only current carriers both lack a native grant.
    for (const [nativePolicy, currentPolicy, agent] of [
      [undefined, "SIMULATED:files-only", undefined],
      ["SIMULATED:files-and-scheduling", "SIMULATED:files-only", undefined],
      ["SIMULATED:files-only", undefined, undefined],
      ["SIMULATED:files-only", undefined, "openclaw-antigravity-system-only"],
    ] as const) {
      const sessionBindings = bindings();
      const request = attempt(mock.root);
      const owner = {
        agentId: "test", storePath: join(mock.root, "SIMULATED-session-store.json"),
        openclawSessionId: request.sessionId, openclawSessionKey: request.sessionKey!,
      };
      const first = await sessionBindings.beginAttempt({
        ...owner, modelId: model, scopeKey: "SIMULATED:policy-resume", assertActive() {},
        ...(nativePolicy !== undefined ? { nativePolicy } : {}),
      });
      const binding = await sessionBindings.bindFresh({
        ...owner, modelId: model, conversationId: "native-conversation", lease: first,
      });
      await sessionBindings.endAttempt(first, { terminationConfirmed: true });
      const result = await runAntigravityAttempt({
        hostContracts: sourceHostContracts(), attempt: request, sessionBindings,
        ...(currentPolicy !== undefined ? { nativePolicy: currentPolicy } : {}),
        pluginConfig: resolveAntigravityPluginConfig({
          command: mock.command, project: "task-project", ...(agent ? { agent } : {}),
        }),
      });
      assert.equal(result.terminal.kind, "failed");
      assert.match(result.assistantTexts?.join("\n") ?? "", /stage=session_prepare/u);
      assert.equal(result.antigravityEvidence.invocation, "not_started");
      assert.equal(result.currentAttemptReplayMetadata?.replaySafe, true);
      for (const path of [mock.calls, mock.discovery, mock.prompt, mock.effect]) {
        assert.equal(await exists(path), false, path);
      }
      assert.deepEqual(await sessionBindings.resolve(owner, nativePolicy), binding);
      await sessionBindings.assertResultCurrent(first);
    }
  } finally { await mock.cleanup(); }
});
