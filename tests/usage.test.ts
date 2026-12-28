import assert from "node:assert/strict";
import test from "node:test";

import { collectAgyUsage, createAgyUsageHooks, normalizeAgyUsage } from "../src/usage.ts";
import { formatAgyUsage, registerAntigravityUsageCli, registerAntigravityUsageCommand } from "../src/usage-cli.ts";

const now = Date.parse("2026-12-05T12:00:00Z");
const next = "2026-12-05T16:00:00Z";

function usage(groups: unknown[], extras: Record<string, unknown> = {}) {
  return { status: "SUCCESS", num_turns: 0, command: { name: "usage", data: { groups, ...extras } } };
}

test("preserves AGY group and window identities, remaining fraction, reset and explicit zero balances", () => {
  const snapshot = normalizeAgyUsage(usage([
    { name: "Gemini models", buckets: [
      { window: "5h", remaining_fraction: 0.75, reset_time: next },
      { window: "weekly", remaining_fraction: 0, reset_time: next },
    ] },
    { name: "Claude models", buckets: [{ window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }] },
  ], { plan: "Test plan", remaining_credits: 0, email: "unrelated@example.invalid" }), now);
  assert.deepEqual(snapshot, {
    provider: "antigravity", displayName: "Antigravity", plan: "Test plan",
    billing: [{ type: "balance", label: "AI credits", amount: 0, unit: "credits" }],
    windows: [
      { label: "5h", groupLabel: "Gemini models", usedPercent: 25, resetAt: Date.parse(next) },
      { label: "weekly", groupLabel: "Gemini models", usedPercent: 100, resetAt: Date.parse(next) },
      { label: "weekly", groupLabel: "Claude models", usedPercent: 0 },
    ],
  });
});

test("quota display distinguishes near-empty and near-full readings and reports plan-only availability", () => {
  const readings = [0, 0.000001, 0.5, 0.999999, 1];
  const snapshot = normalizeAgyUsage(usage([{ name: "Group", buckets: readings.map((remaining_fraction, i) =>
    ({ window: "limit-" + i, remaining_fraction })) }], { plan: "Test plan", remaining_credits: 0 }), now);
  assert.equal(formatAgyUsage(snapshot), [
    "Antigravity (Test plan)", "Group · limit-0: 0% remaining", "Group · limit-1: <0.01% remaining",
    "Group · limit-2: 50% remaining", "Group · limit-3: >99.99% remaining", "Group · limit-4: 100% remaining",
    "AI credits: 0 credits",
  ].join("\n"));
  assert.equal(formatAgyUsage(normalizeAgyUsage(usage([], { plan: "Test plan" }), now)),
    "Antigravity (Test plan)\nAGY reported no current quota readings.");
});

test("unknown, expired, disabled and malformed readings never become percentages or credit balances", () => {
  const snapshot = normalizeAgyUsage(usage([{ name: "Group", buckets: [
    { window: "empty" }, { window: "disabled", disabled: true, remaining_fraction: 1 },
    { window: "past", remaining_fraction: 0, reset_time: "2026-12-01T00:00:00Z" },
    { window: "invalid reset", remaining_fraction: 0, reset_time: "tomorrow" },
    { window: "impossible date", remaining_fraction: 0.75, reset_time: "2027-02-30T00:00:00Z" },
    { window: "malformed", remaining_fraction: "0" }, { window: "range", remaining_fraction: 1.5 },
    { window: "absolute", remaining_amount: 42 },
  ] }], { remaining_credits: false }), now);
  assert.deepEqual(snapshot, {
    provider: "antigravity", displayName: "Antigravity", windows: [],
    summary: "Group · absolute: 42 remaining",
  });
  for (const bad of [
    undefined, {}, usage([]), { ...usage([]), num_turns: 1 }, { ...usage([]), status: "ERROR" },
    { ...usage([]), command: { name: "another-command", data: { remaining_credits: 0 } } },
  ]) {
    const value = normalizeAgyUsage(bad, now);
    assert.ok(value.error);
    assert.deepEqual(value.windows, []);
    assert.equal(value.billing, undefined);
    assert.equal(value.plan, undefined);
  }
});

test("absolute quota keeps its reported future reset and respects unopened or expired windows", () => {
  const snapshot = normalizeAgyUsage(usage([{ name: "Group", buckets: [
    { window: "daily", remaining_amount: 0, reset_time: "2026-12-05T19:00:00+03:00" },
    { window: "unopened", remaining_amount: 12, reset_time: "1970-01-01T00:00:00Z" },
    { window: "expired", remaining_amount: 42, reset_time: "2026-12-05T12:00:00Z" },
  ] }]), now);
  assert.deepEqual(snapshot, {
    provider: "antigravity", displayName: "Antigravity", windows: [],
    summary: "Group · daily: 0 remaining · resets 2026-12-05T16:00:00.000Z\nGroup · unopened: 12 remaining",
  });
});

test("native collection makes one bounded metadata call with caller scope and cancellation", async () => {
  const controller = new AbortController();
  const env = { PATH: "/fixture/bin" };
  let calls = 0;
  const read = () => collectAgyUsage({ command: "custom-agy", cwd: "/fixture", env, timeoutMs: 60_000, signal: controller.signal }, async options => {
    calls++;
    assert.deepEqual(options, {
      command: "custom-agy", cwd: "/fixture", env, timeoutMs: 10_000, signal: controller.signal,
      args: ["usage", "--output-format", "json"], maxOutputBytes: 262_144,
    });
    controller.abort();
    return { exitCode: 0, stdout: JSON.stringify(usage([], { remaining_credits: 100 })) };
  });
  assert.match((await read()).error!, /cancel/);
  assert.match((await read()).error!, /cancel/);
  assert.equal(calls, 1);
});

test("unavailable command, native login errors and invalid JSON never quote native output", async () => {
  const secret = "ACCOUNT-DIAGNOSTIC";
  const successful = await collectAgyUsage({ command: "fixture", timeoutMs: 250 }, async (options) => {
    assert.equal(options.timeoutMs, 250);
    return { exitCode: 0, stdout: JSON.stringify(usage([{ name: "Group", buckets: [{ window: "5h", remaining_fraction: 0.5 }] }])) };
  });
  assert.equal(successful.windows[0]?.usedPercent, 50);
  for (const read of [
    async () => ({ exitCode: 2, stdout: secret }), async () => ({ exitCode: 0, stdout: secret }),
    async () => { throw Error(secret); },
  ]) {
    const s = await collectAgyUsage({ command: "fixture" }, read);
    assert.ok(s.error);
    assert.ok(!s.error.includes(secret));
    assert.deepEqual(s.windows, []);
  }
});

test("provider native login declines token fallback and avoids attributing a different credential", async () => {
  const hooks = createAgyUsageHooks("never-run");
  const forbidden = () => { throw Error("credential accessor touched"); };
  assert.deepEqual(await hooks.resolveUsageAuth!({
    resolveOAuthToken: forbidden, resolveApiKeyFromConfigAndStore: forbidden,
    resolveApiKeyCandidatesFromConfigAndStore: forbidden,
  } as never), { handled: true });
  for (const fields of [{ token: "different-token" }, { requiredAuthProfileId: "other" }, { authProfileId: "other" }, { accountId: "other" }, { email: "other" }]) {
    const result = await hooks.fetchUsageSnapshot!({ provider: "antigravity", ...fields } as never);
    assert.match(result!.error!, /attributed/);
    assert.deepEqual(result!.windows, []);
  }
});

test("usage CLI is lazy at metadata registration and advertises its exact root", () => {
  const calls: unknown[] = [];
  registerAntigravityUsageCli({
    get pluginConfig() { throw Error("metadata accessed runtime configuration"); },
    registerCli(handler: unknown, options: unknown) { calls.push(typeof handler, options); },
  } as never);
  assert.deepEqual(calls, ["function", { descriptors: [{
    name: "antigravity", description: "Inspect Antigravity CLI readiness and account usage", hasSubcommands: true,
  }] }]);
});

test("Control UI quota is restricted to authenticated WebChat administrators", async () => {
  type Api = Parameters<typeof registerAntigravityUsageCommand>[0];
  type Command = Parameters<Api["registerCommand"]>[0];
  let command!: Command;
  registerAntigravityUsageCommand({
    registerCommand(value: Command) { command = value; },
  } as Api, "/missing/fixture/agy");
  assert.equal(command.name, "agyusage");
  assert.equal(command.requireAuth, true);
  assert.deepEqual(command.channels, ["webchat"]);
  assert.deepEqual(command.requiredScopes, ["operator.admin"]);
  const admin = { channel: "webchat", isAuthorizedSender: true, gatewayClientScopes: ["operator.admin"] };
  for (const variation of [{ channel: "external" }, { isAuthorizedSender: false },
    { gatewayClientScopes: ["operator.read"] }, { gatewayClientScopes: undefined }]) {
    const result = await command.handler({ ...admin, ...variation } as never);
    assert.match(result.text!, /requires an administrator/);
  }
  const unavailable = await command.handler(admin as never);
  assert.match(unavailable.text!, /unavailable/);
  assert.doesNotMatch(unavailable.text!, /fixture/);
});

test("doctor distinguishes the missing workspace from a missing project without launching AGY", async () => {
  const { inspectAntigravityReadiness } = await import("../src/readiness.ts");
  const { resolveAntigravityPluginConfig } = await import("../src/config.ts");
  const config = resolveAntigravityPluginConfig({ command: "never-execute-this-fixture" });
  const absent = await inspectAntigravityReadiness({ config });
  assert.equal(absent.ready, false);
  assert.equal(absent.stage, "workspace");
  const local = await inspectAntigravityReadiness({ config, workspaceDir: process.cwd() });
  assert.equal(local.stage, "project");
  assert.equal(local.version, null);
  assert.equal(local.models, null);
  assert.match(local.projectMembership, /verify/);
  assert.match(local.policy, /profiles and exec approvals do not control AGY's native shell/);
});
