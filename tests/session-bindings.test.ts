import assert from "node:assert/strict";
import test from "node:test";
import {
  AntigravitySessionBindings,
  type AntigravitySessionRuntime,
  type AntigravityOpenClawSession,
} from "../src/harness/session-bindings.ts";

type Entry = { sessionId: string; lifecycleRevision: string; pluginExtensions?: Record<string, unknown> };
const identity = { openclawSessionId: "session-1", openclawSessionKey: "agent:main:child:1", agentId: "main", storePath: "/fixture/canonical.sqlite" };
const modelId = "gemini-3.8-flash-high";
const scopeKey = "fixture:native-binding-key";
const qualifiedFixture = { atomicMutation: { evidence: "SIMULATED atomic snapshot/commit fixture; not host P05 qualification" } };
const noOp = () => {};
const key = (p: { sessionKey: string; agentId?: string; storePath?: string }) => JSON.stringify([p.storePath, p.agentId, p.sessionKey]);
const identityKey = (p: AntigravityOpenClawSession) => key({ sessionKey: p.openclawSessionKey!, agentId: p.agentId, storePath: p.storePath });
function createRuntime() {
  const rows = new Map<string, Entry>();
  let beforeCommit: (() => void | Promise<void>) | undefined;
  const runtime = {
    async getSessionEntryAsync(p: { sessionKey: string; agentId?: string; storePath?: string }) {
      const row = rows.get(key(p));
      return row ? structuredClone(row) : undefined;
    },
    async withCurrentSessionEntry<T>(p: { sessionKey: string; agentId?: string; storePath?: string }, consume: (entry: Entry | undefined) => T) {
      const entry = await this.getSessionEntryAsync(p);
      assert.deepEqual(entry, rows.get(key(p)), "SIMULATED current-session snapshot is stale");
      return consume(entry as Entry | undefined);
    },
    async listSessionEntriesAsync() { throw new Error("must never infer canonical authority by listing/default selection"); },
    async prepareSessionEntryPatch(p: { sessionKey: string; agentId?: string; storePath?: string; authority?: { kind: "host"; assertCurrent: () => void } | { kind: "source"; source: () => void };
      prepare: (row: Entry) => Partial<Entry> | null | Promise<Partial<Entry> | null> }) {
      const row = rows.get(key(p));
      if (!row) return null;
      const snapshot = JSON.stringify(row);
      const patch = await p.prepare(structuredClone(row));
      await beforeCommit?.();
      // This fixture models a host transaction; it does not establish real
      // host cross-process behavior. Competing snapshots never overwrite.
      if (JSON.stringify(rows.get(key(p))) !== snapshot) throw new Error("SIMULATED host snapshot conflict");
      if (p.authority?.kind === "source") p.authority.source();
      else p.authority?.assertCurrent();
      const next = patch ? { ...row, ...structuredClone(patch) } : row;
      rows.set(key(p), next);
      return structuredClone(next);
    },
  } as unknown as AntigravitySessionRuntime;
  const bindings = new AntigravitySessionBindings(runtime, qualifiedFixture);
  const set = (p = identity, entry: Entry = { sessionId: p.openclawSessionId, lifecycleRevision: "host-generation-1" }) => rows.set(identityKey(p), entry);
  const get = (p = identity) => rows.get(identityKey(p))!;
  set();
  return { runtime, rows, bindings, set, get, beforeCommit: (callback?: () => void | Promise<void>) => { beforeCommit = callback; } };
}
async function begin(f: ReturnType<typeof createRuntime>, extra = {}) {
  return f.bindings.beginAttempt({ ...identity, modelId, scopeKey, assertActive: noOp, ...extra });
}
async function bind(f: ReturnType<typeof createRuntime>, lease: Awaited<ReturnType<typeof begin>>, conversationId = "conversation-1") {
  return f.bindings.bindFresh({ ...identity, conversationId, modelId, lease });
}

test("fresh/resume binding survives instance restart in canonical metadata and preserves unrelated slots", async () => {
  const f = createRuntime();
  f.get().pluginExtensions = { other: { keep: true } };
  const first = await begin(f);
  assert.equal(first.binding, undefined);
  const binding = await bind(f, first);
  assert.deepEqual(await bind(f, first), binding);
  await f.bindings.endAttempt(first, { terminationConfirmed: true });
  assert.throws(first.assertActive, /retired/);
  const restarted = new AntigravitySessionBindings(f.runtime, qualifiedFixture);
  assert.deepEqual(await restarted.resolve(identity), binding);
  const resumed = await restarted.beginAttempt({ ...identity, modelId, scopeKey, assertActive: noOp });
  assert.deepEqual(resumed.binding, binding);
  assert.equal(resumed.epoch, first.epoch);
  assert.notEqual(resumed.token, first.token);
  assert.deepEqual(f.get().pluginExtensions?.other, { keep: true });
});

test("unknown host atomicity or canonical target blocks before claiming", async () => {
  const f = createRuntime();
  await assert.rejects(new AntigravitySessionBindings(f.runtime).beginAttempt({ ...identity, modelId, scopeKey, assertActive: noOp }), /qualified host cross-process/);
  for (const property of ["storePath", "agentId", "openclawSessionKey"]) {
    await assert.rejects(begin(f, { [property]: undefined }), /nonempty exact string/);
  }
  assert.equal(f.get().pluginExtensions, undefined);
});

test("missing host generation cannot create an invented baseline", async () => {
  const f = createRuntime();
  delete (f.get() as Partial<Entry>).lifecycleRevision;
  await assert.rejects(begin(f), /host lifecycle revision/);
  assert.equal(f.get().pluginExtensions, undefined);
});

test("model or captured binding key changes reject resume without altering metadata", async () => {
  const f = createRuntime();
  const lease = await begin(f); await bind(f, lease); await f.bindings.endAttempt(lease, { terminationConfirmed: true });
  const before = structuredClone(f.get());
  for (const extra of [{ modelId: "gemini-3.8-flash-low" }, { scopeKey: "fixture:other-binding-key" }]) {
    await assert.rejects(begin(f, extra), /scope changed/);
    assert.deepEqual(f.get(), before);
  }
});

test("session/store metadata cannot be copied into another canonical owner", async () => {
  const f = createRuntime(); const lease = await begin(f); await bind(f, lease);
  for (const alternate of [{ ...identity, storePath: "/other/canonical.sqlite" }, { ...identity, agentId: "other" }, { ...identity, openclawSessionKey: "agent:main:child:2" }, { ...identity, openclawSessionId: "session-2" }]) {
    f.set(alternate, { ...structuredClone(f.get()), sessionId: alternate.openclawSessionId });
    await assert.rejects(() => f.bindings.resolve(alternate), /invalid ANTIGRAVITY/);
  }
});

test("simultaneous process-like claim snapshots admit exactly one writer; interrupted claims survive restart", async () => {
  const f = createRuntime();
  const independent = new AntigravitySessionBindings(f.runtime, qualifiedFixture);
  const results = await Promise.allSettled([begin(f), independent.beginAttempt({ ...identity, modelId, scopeKey, assertActive: noOp })]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.filter((r) => r.status === "rejected").length, 1);
  await assert.rejects(independent.beginAttempt({ ...identity, modelId, scopeKey, assertActive: noOp }), /active or interrupted attempt/);
});

test("uncertain termination retains durable claim and revokes callbacks", async () => {
  const f = createRuntime(); const lease = await begin(f); await bind(f, lease);
  await f.bindings.endAttempt(lease, { terminationConfirmed: false });
  assert.throws(lease.assertActive, /retired/);
  await assert.rejects(begin(f), /active or interrupted attempt/);
});

test("host replacement fences the old init and starts with a fresh epoch", async () => {
  const f = createRuntime();
  const lease = await begin(f);
  await bind(f, lease);
  f.set(identity, { sessionId: identity.openclawSessionId, lifecycleRevision: "host-generation-2" });
  assert.equal(await f.bindings.resolve(identity), undefined);
  await assert.rejects(bind(f, lease, "stale-conversation"), /stale/);
  const next = await begin(f);
  assert.notEqual(next.epoch, lease.epoch);
  assert.equal(next.binding, undefined);
});

test("physical delete/recreate never resurrects old callback even with reused host generation", async () => {
  const f = createRuntime(); const old = await begin(f);
  f.set();
  const next = await begin(f);
  assert.notEqual(next.epoch, old.epoch);
  await assert.rejects(bind(f, old), /stale/);
});

test("a retained 0.3.4 reset tombstone blocks new work without mutation", async () => {
  const f = createRuntime();
  const lease = await begin(f);
  await bind(f, lease);
  const stored = f.get().pluginExtensions!.antigravity as Record<string, unknown>;
  delete stored.activeAttempt;
  stored.resetPending = true;
  const before = structuredClone(f.get());
  await assert.rejects(f.bindings.resolve(identity), /reset is pending/);
  await assert.rejects(begin(f), /reset is pending/);
  await assert.rejects(lease.assertCurrent, /stale/);
  assert.deepEqual(f.get(), before);
});

test("ownership lost after async update but before commit cannot persist stale init", async () => {
  const f = createRuntime(); let active = true;
  const lease = await begin(f, { assertActive: () => { if (!active) throw new Error("host owner retired"); } });
  const before = structuredClone(f.get());
  f.beforeCommit(() => { active = false; });
  await assert.rejects(bind(f, lease), /host owner retired/);
  assert.deepEqual(f.get(), before);
});

test("host lifecycle revision change fences existing callbacks and rejects stored resume", async () => {
  const f = createRuntime(); const lease = await begin(f); await bind(f, lease);
  f.get().lifecycleRevision = "host-generation-2";
  await assert.rejects(lease.assertCurrent, /invalid ANTIGRAVITY/);
  await assert.rejects(() => f.bindings.resolve(identity), /explicit host reset/);
});

test("fresh bind validates exact init model/conversation and cannot switch an existing conversation", async () => {
  const f = createRuntime(); const lease = await begin(f);
  await assert.rejects(f.bindings.bindFresh({ ...identity, modelId: "other-model", conversationId: "conversation-1", lease }), /init model/);
  await assert.rejects(bind(f, lease, " conversation-1 "), /nonempty exact string/);
  await bind(f, lease);
  await assert.rejects(bind(f, lease, "conversation-2"), /different AGY conversation/);
});

test("present malformed and legacy metadata rejects unchanged until explicitly reset", async () => {
  const baseline = createRuntime(); const lease = await begin(baseline); await bind(baseline, lease);
  const good = structuredClone(baseline.get().pluginExtensions?.antigravity) as Record<string, unknown>;
  const b = good.binding as Record<string, unknown>;
  const malformed = [null, [], "corrupt", 42, true, undefined,
    { schema: "antigravity-native-session-binding/v1", harnessId: "antigravity", openclawSessionId: "session-1", conversationId: "legacy", modelId },
    { ...good, epoch: "" }, { ...good, resetPending: false }, { ...good, binding: null },
    { ...good, activeAttempt: [] }, { ...good, binding: { ...b, modelId: 3 } },
    { ...good, binding: { ...b, conversationId: " " } }, { ...good, binding: { ...b, epoch: "wrong-epoch" } },
    { ...good, binding: { ...b, openclawSessionKey: "wrong-key" } }, { ...good, extraneousScope: "unexpected" },
    { ...good, binding: { ...b, modelID: modelId } }];
  for (const bad of malformed) {
    const f = createRuntime(); f.get().pluginExtensions = { other: { keep: true }, antigravity: bad };
    const before = structuredClone(f.get());
    await assert.rejects(() => f.bindings.resolve(identity), /invalid ANTIGRAVITY/);
    await assert.rejects(begin(f), /invalid ANTIGRAVITY/);
    assert.deepEqual(f.get(), before);
    assert.deepEqual(f.get().pluginExtensions?.other, { keep: true });
  }
});


test("failed persistence never fabricates a successful binding from the attempted value", async () => {
  const f = createRuntime(); const lease = await begin(f);
  const original = f.runtime.prepareSessionEntryPatch;
  f.runtime.prepareSessionEntryPatch = async () => null;
  await assert.rejects(bind(f, lease), /failed to persist.*do not retry native inference/);
  assert.equal(await f.bindings.resolve(identity), undefined);
  f.runtime.prepareSessionEntryPatch = original;
});

test("a competing canonical write between preparation and commit cannot be overwritten", async () => {
  const f = createRuntime(); const lease = await begin(f);
  f.beforeCommit(() => { f.get().pluginExtensions = { ...f.get().pluginExtensions, other: { concurrent: true } }; });
  await assert.rejects(bind(f, lease), /snapshot conflict/);
  assert.equal(await f.bindings.resolve(identity), undefined);
  assert.deepEqual(f.get().pluginExtensions?.other, { concurrent: true });
});


test("settled final-result fence survives callback retirement and is revoked by another attempt", async () => {
  const f = createRuntime(); const lease = await begin(f); await bind(f, lease);
  await assert.rejects(() => f.bindings.assertResultCurrent(lease), /not settled/);
  await f.bindings.endAttempt(lease, { terminationConfirmed: true });
  assert.throws(lease.assertActive, /retired/);
  await f.bindings.assertResultCurrent(lease);
  const next = await begin(f);
  await assert.rejects(() => f.bindings.assertResultCurrent(lease), /delivery revoked/);
  await f.bindings.endAttempt(next, { terminationConfirmed: true });
  await assert.rejects(() => f.bindings.assertResultCurrent(lease), /delivery revoked/);
  await f.bindings.assertResultCurrent(next);
});

test("reset and binding mismatch revoke delayed final-result delivery", async () => {
  const f = createRuntime(); const lease = await begin(f); await bind(f, lease);
  await f.bindings.endAttempt(lease, { terminationConfirmed: true });
  const envelope = f.get().pluginExtensions?.antigravity as { binding: { conversationId: string } };
  envelope.binding.conversationId = "another-conversation";
  await assert.rejects(() => f.bindings.assertResultCurrent(lease), /invalid ANTIGRAVITY/);
  envelope.binding.conversationId = "conversation-1";
  f.set(identity, { sessionId: identity.openclawSessionId, lifecycleRevision: "host-generation-2" });
  await assert.rejects(() => f.bindings.assertResultCurrent(lease), /delivery revoked/);
});


test("retired cleanup cannot publish a delayed settled-attempt commit", async () => {
  const f = createRuntime(); const lease = await begin(f); await bind(f, lease);
  const before = structuredClone(f.get());
  let releaseCommit!: () => void;
  let markPrepared!: () => void;
  const commitReleased = new Promise<void>((resolve) => { releaseCommit = resolve; });
  const prepared = new Promise<void>((resolve) => { markPrepared = resolve; });
  f.beforeCommit(async () => { markPrepared(); await commitReleased; });
  let cleanupActive = true;
  const settling = f.bindings.endAttempt(lease, { terminationConfirmed: true, assertCommitAllowed: () => {
    if (!cleanupActive) throw new Error("cleanup ownership retired");
  } });
  await prepared;
  cleanupActive = false;
  releaseCommit();
  await assert.rejects(settling, /cleanup ownership retired/);
  assert.deepEqual(f.get(), before);
  await assert.rejects(() => f.bindings.assertResultCurrent(lease), /not settled/);
  assert.throws(lease.assertActive, /retired/);
});


test("old generic CLI bindings and foreign harness ownership require a host reset without conversion", async () => {
  for (const previous of [
    { cliSessionIds: { "antigravity-cli": "old-native-conversation" } },
    { agentHarnessId: "another-harness" },
  ]) {
    const f = createRuntime(); Object.assign(f.get(), previous);
    const before = structuredClone(f.get());
    await assert.rejects(f.bindings.resolve(identity), /reset|new session/);
    await assert.rejects(begin(f), /reset|new session/);
    assert.deepEqual(f.get(), before);
  }
});

test("deletion during prepared binding rejects once and never recreates the canonical row", async () => {
  const f = createRuntime(); const lease = await begin(f);
  let commits = 0;
  f.beforeCommit(() => { commits++; f.rows.delete(identityKey(identity)); });
  await assert.rejects(bind(f, lease), /snapshot conflict/);
  assert.equal(commits, 1);
  assert.equal(f.rows.has(identityKey(identity)), false);
});

test("owner revocation during an awaited full-entry check fences its late snapshot", async () => {
  const f = createRuntime(); let active = true;
  const lease = await begin(f, { assertActive: () => { if (!active) throw new Error("owner replaced"); } });
  const read = f.runtime.getSessionEntryAsync.bind(f.runtime);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  f.runtime.getSessionEntryAsync = async (params) => { const entry = await read(params); entered(); await gate; return entry; };
  const pending = lease.assertCurrent();
  await started; active = false; release();
  await assert.rejects(pending, /owner replaced/);
  assert.ok(f.get().pluginExtensions?.antigravity, "revocation does not clear a possibly owned durable claim");
});

const restrictedNativePolicy = "agy-native-tools/v1:workspace-files";
const widerNativePolicy = "agy-native-tools/v1:workspace-files-and-schedule";

test("native permissions bind atomically to a fresh conversation and survive compatible resume", async () => {
  const f = createRuntime();
  const first = await begin(f, { nativePolicy: restrictedNativePolicy });
  assert.equal(first.nativePolicy, restrictedNativePolicy);
  const binding = await bind(f, first);
  assert.equal(binding.nativePolicy, restrictedNativePolicy);
  assert.deepEqual(await bind(f, first), binding);
  await f.bindings.endAttempt(first, { terminationConfirmed: true });
  await f.bindings.assertResultCurrent(first);
  const restarted = new AntigravitySessionBindings(f.runtime, qualifiedFixture);
  assert.deepEqual(await restarted.resolve(identity, restrictedNativePolicy), binding);
  const resumed = await restarted.beginAttempt({
    ...identity, modelId, scopeKey, nativePolicy: restrictedNativePolicy, assertActive: noOp,
  });
  assert.equal(resumed.nativePolicy, restrictedNativePolicy);
  assert.deepEqual(resumed.binding, binding);
  assert.equal(resumed.binding?.conversationId, "conversation-1");
});

test("wider and unproven native grants reject restricted resume before a claim or metadata change", async () => {
  for (const nativePolicy of [undefined, widerNativePolicy]) {
    const f = createRuntime();
    const first = await begin(f, nativePolicy !== undefined ? { nativePolicy } : {});
    await bind(f, first);
    await f.bindings.endAttempt(first, { terminationConfirmed: true });
    const before = structuredClone(f.get());
    await assert.rejects(f.bindings.resolve(identity, restrictedNativePolicy), /native tool policy/);
    await assert.rejects(begin(f, { nativePolicy: restrictedNativePolicy }), /native tool policy/);
    assert.deepEqual(f.get(), before);
    const compatible = await begin(f, nativePolicy !== undefined ? { nativePolicy } : {});
    assert.equal(compatible.binding?.nativePolicy, nativePolicy);
    assert.equal(compatible.binding?.conversationId, "conversation-1");
  }
});

test("a restricted binding rejects absent current policy while ordinary unrestricted resumes remain compatible", async () => {
  for (const nativePolicy of [undefined, restrictedNativePolicy]) {
    const f = createRuntime();
    const policy = nativePolicy !== undefined ? { nativePolicy } : {};
    const first = await begin(f, policy);
    const binding = await bind(f, first);
    await f.bindings.endAttempt(first, { terminationConfirmed: true });
    if (nativePolicy !== undefined) {
      const before = structuredClone(f.get());
      await assert.rejects(f.bindings.resolve(identity), /native tool policy/);
      await assert.rejects(begin(f), /native tool policy/);
      assert.deepEqual(f.get(), before);
      await f.bindings.assertResultCurrent(first);
    }
    // Rejected transitions do not retire the original grant or prevent a
    // later matching resume; absent-to-absent remains an ordinary resume.
    assert.deepEqual(await f.bindings.resolve(identity, nativePolicy), binding);
    const resumed = await begin(f, policy);
    assert.equal(resumed.nativePolicy, nativePolicy);
    assert.deepEqual(await bind(f, resumed), binding);
    await f.bindings.endAttempt(resumed, { terminationConfirmed: true });
    assert.deepEqual(await f.bindings.resolve(identity, nativePolicy), binding);
    await f.bindings.assertResultCurrent(resumed);
    assert.equal(Object.hasOwn(binding, "nativePolicy"), nativePolicy !== undefined);
  }
});

test("malformed native policy metadata and mismatched grant records reject without repair", async () => {
  const good = createRuntime();
  const lease = await begin(good, { nativePolicy: restrictedNativePolicy });
  await bind(good, lease);
  const envelope = structuredClone(good.get().pluginExtensions!.antigravity) as Record<string, unknown>;
  const binding = envelope.binding as Record<string, unknown>;
  const active = envelope.activeAttempt as Record<string, unknown>;
  const malformed = [
    ...[null, "", " policy", 3, undefined].map((nativePolicy) => ({
      ...envelope, binding: { ...binding, nativePolicy },
    })),
    { ...envelope, activeAttempt: { ...active, nativePolicy: widerNativePolicy } },
  ];
  for (const antigravity of malformed) {
    const f = createRuntime();
    f.get().pluginExtensions = { antigravity };
    const before = structuredClone(f.get());
    await assert.rejects(f.bindings.resolve(identity), /invalid ANTIGRAVITY/);
    await assert.rejects(begin(f, { nativePolicy: restrictedNativePolicy }), /invalid ANTIGRAVITY/);
    assert.deepEqual(f.get(), before);
  }
});

test("native grant replacement revokes active and settled authority", async () => {
  for (const settled of [false, true]) {
    const f = createRuntime();
    const lease = await begin(f, { nativePolicy: restrictedNativePolicy });
    await bind(f, lease);
    if (settled) await f.bindings.endAttempt(lease, { terminationConfirmed: true });
    const envelope = f.get().pluginExtensions!.antigravity as {
      binding: { nativePolicy: string };
      activeAttempt: { nativePolicy: string };
      lastSettledAttempt: { nativePolicy: string };
    };
    envelope.binding.nativePolicy = widerNativePolicy;
    (settled ? envelope.lastSettledAttempt : envelope.activeAttempt).nativePolicy = widerNativePolicy;
    if (settled) {
      await assert.rejects(f.bindings.assertResultCurrent(lease), /delivery revoked/);
    } else {
      await assert.rejects(lease.assertCurrent(), /stale/);
      const before = structuredClone(f.get());
      await f.bindings.endAttempt(lease, { terminationConfirmed: true });
      assert.deepEqual(f.get(), before);
    }
  }
});

test("a competing native-policy write cannot commit a stale compatible resume", async () => {
  const f = createRuntime();
  const first = await begin(f, { nativePolicy: restrictedNativePolicy });
  await bind(f, first);
  await f.bindings.endAttempt(first, { terminationConfirmed: true });
  assert.equal((await f.bindings.resolve(identity, restrictedNativePolicy))?.nativePolicy, restrictedNativePolicy);
  f.beforeCommit(() => {
    const envelope = f.get().pluginExtensions!.antigravity as {
      binding: { nativePolicy: string };
      lastSettledAttempt: { nativePolicy: string };
    };
    envelope.binding.nativePolicy = widerNativePolicy;
    envelope.lastSettledAttempt.nativePolicy = widerNativePolicy;
  });
  await assert.rejects(begin(f, { nativePolicy: restrictedNativePolicy }), /snapshot conflict/);
  assert.equal((await f.bindings.resolve(identity, widerNativePolicy))?.nativePolicy, widerNativePolicy);
});
