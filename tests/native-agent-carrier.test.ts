import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import type { AgentHarnessAttemptParamsV2 } from "../src/host/types.ts";
import { acquireAntigravityNativeAgentCarrier } from "../src/harness/native-agent-carrier.ts";
import { ANTIGRAVITY_OPENCLAW_SAFE_DENY_TOOLS, deriveAgyCarrierTools, normalizeQualifiedSafeDeniedTools } from "../src/harness/tool-policy.ts";

const SAFE_DENIES = ["gateway", "agents_list", "openclaw", "session_status", "progress_card",
  "conversations_list", "sessions_list", "sessions_history", "sessions_search"] as const;
function attempt(denies: readonly string[], extraSystemPrompt = "SYSTEM-BOUNDARY") {
  return {
    pluginHarnessToolPolicySafeDeniedTools: [...denies],
    extraSystemPrompt,
    hostCapabilities: { assertActive() {} },
  } as unknown as AgentHarnessAttemptParamsV2;
}

function acquire(home: string, input: AgentHarnessAttemptParamsV2) {
  return acquireAntigravityNativeAgentCarrier(input, () => ({ HOME: home }), performance.now() + 5_000);
}

async function waitForFile(path: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Prepared parent policy and ordinary hidden-child additions.
const MAIN_DENIES = [
  "skill_workshop", "nodes", "canvas", "dir_fetch", "file_fetch", "tts",
  "image_generate", "video_generate", "music_generate", "browser", "automations",
  "dir_list", "view_image", "web_fetch", "computer", "mobile_ui", "file_write", "skill_library",
] as const;
const CHILD_DENIES = [
  "gateway", "agents_list", "openclaw", "session_status", "progress_card", "automations",
  "message", "sessions_send", "conversations_list", "conversations_send", "conversations_turn",
  "memory_store", "memory_recall", "memory_forget", "wiki_search", "wiki_get", "wiki_apply", "lobster",
] as const;

test("audited native effects and host-only controls are qualified; arbitrary restrictions remain unknown", () => {
  assert.deepEqual(normalizeQualifiedSafeDeniedTools(SAFE_DENIES), [...SAFE_DENIES].sort());
  for (const name of [...MAIN_DENIES, ...CHILD_DENIES, "sessions_spawn", "subagents"]) {
    assert.ok(new Set<string>(ANTIGRAVITY_OPENCLAW_SAFE_DENY_TOOLS).has(name));
  }
  assert.throws(() => normalizeQualifiedSafeDeniedTools(["gateway", "gateway"]), /duplicate/u);
  for (const name of ["exec", "read", "write", "*", "future_native_tool"]) {
    assert.throws(() => normalizeQualifiedSafeDeniedTools(["gateway", name]), /unqualified/u);
  }
});

test("unqualified restrictions refuse before reading the environment or starting AGY", async () => {
  for (const denied of ["exec", "read", "write", "*", "future_native_tool"]) {
    await assert.rejects(acquireAntigravityNativeAgentCarrier(attempt(["gateway", denied]), () => {
      throw new Error("forbidden request reached native preparation");
    }, Infinity), /unqualified OpenClaw tool deny/u);
  }
});

test("ordinary main, hidden orchestrator and leaf policies use native selection and retain local work", async () => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-ordinary-policy-"));
  try {
    for (const denies of [
      MAIN_DENIES,
      [...new Set([...MAIN_DENIES, ...CHILD_DENIES])],
      [...new Set([...MAIN_DENIES, ...CHILD_DENIES, "subagents", "sessions_list",
        "sessions_history", "sessions_search", "sessions_spawn"])],
    ]) {
      const lease = await acquire(root, attempt(denies));
      assert.ok(lease);
      const path = join(root, ".gemini", "config", "agents", lease.agentName, "agent.md");
      const content = await readFile(path, "utf8");
      const selected = [...content.matchAll(/^  - ([a-z_]+)$/gmu)].map((match) => match[1]);
      assert.match(content, /excludeDefaultComponents: true/u);
      assert.match(content, /inheritCustomizations: false/u);
      assert.match(content, /inheritMcp: false/u);
      assert.match(content, /SYSTEM-BOUNDARY$/u);
      assert.match(lease.nativePolicy!, /^agy-tool-selection-v1:[a-f0-9]{64}$/u);
      assert.deepEqual(lease.safeDeniedTools, [...denies].sort());
      for (const tool of ["write_file", "edit_file", "run_command", "manage_task", "ask_question", "search_web"]) {
        assert.ok(selected.includes(tool), tool);
      }
      // view_image excludes the media-capable reader; local text reads still
      // use the separately allowed run_command. Node file_write is not write.
      for (const tool of ["read_file", "schedule", "read_url_content", "generate_image",
        "invoke_subagent", "define_subagent", "manage_subagents", "run_workflow", "swarm"]) {
        assert.equal(selected.includes(tool), false, tool);
      }
      if (new Set<string>(denies).has("message")) assert.equal(selected.includes("send_message"), false);
      assert.equal(existsSync(join(dirname(path), "plugins")), false);
      assert.doesNotMatch(content, /PreToolUse|hooks:|plugins:/u);
      lease.adapter.namedAgentCarrier!.assertCurrent();
      writeFileSync(path, content.replace("excludeDefaultComponents: true", "excludeDefaultComponents: false"));
      assert.throws(lease.adapter.namedAgentCarrier!.assertCurrent, /carrier changed/u);
      writeFileSync(path, content);
      await lease.release();
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("native omissions follow the denied effect and preserve permitted workspace tools", () => {
  for (const denied of ["message", "sessions_send", "conversations_send", "conversations_turn"]) {
    const tools = deriveAgyCarrierTools([denied]);
    assert.equal(tools.includes("send_message"), false);
    assert.ok(tools.includes("read_file") && tools.includes("write_file") && tools.includes("run_command"));
  }
  assert.equal(deriveAgyCarrierTools(["automations"]).includes("schedule"), false);
  assert.equal(deriveAgyCarrierTools(["web_fetch"]).includes("read_url_content"), false);
  assert.equal(deriveAgyCarrierTools(["view_image"]).includes("read_file"), false);
  assert.ok(deriveAgyCarrierTools(["file_write"]).includes("write_file"));
  for (const tool of ["invoke_subagent", "define_subagent", "manage_subagents", "run_workflow", "swarm", "generate_image"]) {
    assert.equal(deriveAgyCarrierTools(["sessions_spawn", "subagents", "image_generate"]).includes(tool), false);
  }
});

test("inherited operator controls retain the ordinary child's file grant and standing instructions", async () => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-child-policy-"));
  try {
    const child = ["gateway", "message", "automations", "nodes", "computer", "mobile_ui"];
    const inherited = ["plugins", "screen", "terminal", "portal", "intent"];
    const original = await acquire(root, attempt(child, "Complete the delegated task."));
    const projected = await acquire(root, attempt([...child, ...inherited], "Complete the delegated task."));
    assert.ok(original?.nativePolicy && projected?.nativePolicy);
    try {
      assert.equal(projected.nativePolicy, original.nativePolicy);
      const file = join(root, ".gemini", "config", "agents", projected.agentName, "agent.md");
      const definition = await readFile(file, "utf8");
      assert.match(definition, /inheritCustomizations: false\nexcludeDefaultComponents: true/);
      assert.match(definition, /inheritMcp: false/);
      assert.match(definition, /\n  - read_file\n  - write_file\n/);
      assert.ok(definition.endsWith("\nComplete the delegated task."));
      for (const name of [...inherited, "schedule", "send_message"]) {
        assert.ok(!definition.split("\n").includes(`  - ${name}`), name);
      }
      projected.adapter.namedAgentCarrier!.assertCurrent();
    } finally {
      await projected.release();
      await original.release();
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("conversation grants identify effective tools independently of system text and host-only names", async () => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-native-grants-"));
  try {
    const first = await acquire(root, attempt(["message"], "SYSTEM A"));
    const equivalent = await acquire(root, attempt(["gateway", "conversations_send"], "SYSTEM B"));
    const narrower = await acquire(root, attempt(["message", "automations"], "SYSTEM A"));
    assert.ok(first && equivalent && narrower);
    assert.equal(first.nativePolicy, equivalent.nativePolicy);
    assert.notEqual(first.agentName, equivalent.agentName);
    assert.notEqual(first.nativePolicy, narrower.nativePolicy);
    await first.release();
    await equivalent.release();
    await narrower.release();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("image-tool denial rejects supplied images before native preparation", async () => {
  await assert.rejects(acquireAntigravityNativeAgentCarrier({
    ...attempt(["view_image"]), images: [{ type: "image", data: "SIMULATED", mimeType: "image/png" }],
  } as unknown as AgentHarnessAttemptParamsV2, () => {
    throw new Error("image conflict reached native preparation");
  }, Infinity), /image input conflicts/u);
});

test("the exact definition follows the prepared root and a lost or changed file fails the launch fence", async () => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-prepared-"));
  try {
    const home = join(root, "separate-home");
    const gemini = join(root, "prepared-config");
    mkdirSync(home);
    mkdirSync(gemini);
    const lease = await acquireAntigravityNativeAgentCarrier(attempt(SAFE_DENIES, "EXACT SYSTEM\nRULE"),
      () => ({ HOME: home, GEMINI_HOME: gemini }), performance.now() + 5_000);
    assert.ok(lease);
    assert.equal(existsSync(join(gemini, "config")), false);
    const dir = join(home, ".gemini", "config", "agents", lease.agentName);
    const path = join(dir, "agent.md");
    const content = await readFile(path, "utf8");
    assert.match(content, /EXACT SYSTEM\nRULE$/u);
    assert.match(content, /inheritMcp: false/u);
    assert.match(content, /  - view_file\n/u);
    assert.equal(existsSync(join(dir, "plugins")), false);
    assert.deepEqual(lease.safeDeniedTools, [...SAFE_DENIES].sort());
    const current = lease.adapter.namedAgentCarrier!.assertCurrent;
    writeFileSync(path, content + "changed");
    assert.throws(current, /carrier changed/u);
    rmSync(path);
    assert.throws(current);
    writeFileSync(path, content);
    current();
    await lease.release();
    assert.equal(existsSync(dir), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("missing, relative and symlink prepared HOME cannot select a competing GEMINI_HOME", async () => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-home-identity-"));
  try {
    const other = join(root, "other");
    mkdirSync(other);
    const alias = join(root, "alias");
    symlinkSync(other, alias, "dir");
    for (const HOME of [undefined, "", "relative", join(root, "missing"), alias]) {
      await assert.rejects(acquireAntigravityNativeAgentCarrier(attempt(SAFE_DENIES),
        () => ({ HOME, GEMINI_HOME: other }), performance.now() + 5_000));
    }
    assert.equal(existsSync(join(other, "config")), false);
    const home = join(root, "home");
    mkdirSync(home);
    symlinkSync(other, join(home, ".gemini"), "dir");
    await assert.rejects(acquireAntigravityNativeAgentCarrier(attempt(SAFE_DENIES),
      () => ({ HOME: home, GEMINI_HOME: other }), performance.now() + 5_000));
    assert.equal(existsSync(join(other, "config")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a replaced discovery root cannot be used for launch or lease cleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-carrier-root-"));
  try {
    const lease = await acquire(root, attempt(SAFE_DENIES));
    assert.ok(lease);
    const agents = join(root, ".gemini", "config", "agents");
    const moved = join(root, "moved-agents");
    renameSync(agents, moved);
    mkdirSync(agents);
    assert.throws(lease.adapter.namedAgentCarrier!.assertCurrent, /carrier root changed/u);
    await lease.release();
    assert.equal(existsSync(join(moved, lease.agentName, "agent.md")), true);
    assert.equal(existsSync(join(agents, lease.agentName)), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contended lock yields to cancellation and expires within the attempt budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-carrier-lock-"));
  try {
    const input = attempt(SAFE_DENIES);
    const lease = await acquire(root, input);
    assert.ok(lease);
    const lock = join(root, ".gemini", "config", ".openclaw-antigravity-locks", lease.agentName + ".lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, token: "holder" }));
    const controller = new AbortController();
    const wait = acquire(root, { ...input, abortSignal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(wait, { name: "AbortError" });
    await assert.rejects(acquireAntigravityNativeAgentCarrier(input, () => ({ HOME: root }),
      performance.now() + 30), /timed out acquiring/u);
    assert.equal(existsSync(join(lock, "owner.json")), true);
    lease.adapter.namedAgentCarrier!.assertCurrent();
    rmSync(lock, { recursive: true });
    await lease.release();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a waiter never removes an old ownerless lock or one marked by a dead process", async () => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-abandoned-lock-"));
  try {
    const input = attempt(SAFE_DENIES);
    const seed = await acquire(root, input);
    assert.ok(seed);
    const lock = join(root, ".gemini", "config", ".openclaw-antigravity-locks", seed.agentName + ".lock");
    await seed.release();
    const owner = join(lock, "owner.json");
    const marker = JSON.stringify({ pid: 2147483647, token: "former-owner" });
    const past = new Date(Date.now() - 60_000);
    for (const marked of [false, true]) {
      mkdirSync(lock);
      if (marked) writeFileSync(owner, marker);
      utimesSync(lock, past, past);
      const contend = () => acquireAntigravityNativeAgentCarrier(input, () => ({ HOME: root }),
        performance.now() + 40);
      await Promise.all([assert.rejects(contend(), /timed out acquiring/u),
        assert.rejects(contend(), /timed out acquiring/u)]);
      assert.equal(existsSync(lock), true);
      assert.equal(existsSync(owner), marked);
      if (marked) assert.equal(await readFile(owner, "utf8"), marker);
      rmSync(lock, { recursive: true });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("independent acquisitions share filesystem leases and cannot delete an active carrier", async () => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-carrier-manager-"));
  try {
    const first = await acquire(root, attempt(SAFE_DENIES));
    const second = await acquireAntigravityNativeAgentCarrier(attempt(SAFE_DENIES),
      () => ({ HOME: root, GEMINI_HOME: join(root, "other-config") }), performance.now() + 5_000);
    assert.ok(first && second);
    assert.equal(existsSync(join(root, "other-config")), false);
    assert.equal(first.agentName, second.agentName);
    assert.equal(first.definitionIdentity, second.definitionIdentity);
    const agentDir = join(root, ".gemini", "config", "agents", first.agentName);
    const definitionPath = join(agentDir, "agent.md");

    await first.release();
    assert.equal(existsSync(definitionPath), true);
    second.adapter.namedAgentCarrier?.assertCurrent();

    await second.release();
    assert.equal(existsSync(agentDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("separate processes sharing HOME cannot delete another process active carrier lease", async () => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-carrier-process-"));
  const readyPath = join(root, "child-ready");
  const releasePath = join(root, "child-release");
  const moduleUrl = new URL("../src/harness/native-agent-carrier.ts", import.meta.url).href;
  const childScript = String.raw`
    import { existsSync, writeFileSync } from "node:fs";
    import { acquireAntigravityNativeAgentCarrier } from ${JSON.stringify(moduleUrl)};
    const [root, readyPath, releasePath] = process.argv.slice(1);
    const denies = ${JSON.stringify(SAFE_DENIES)};
    const lease = await acquireAntigravityNativeAgentCarrier({
      pluginHarnessToolPolicySafeDeniedTools: denies, extraSystemPrompt: "SYSTEM-BOUNDARY",
      hostCapabilities: { assertActive() {} },
    }, () => ({ HOME: root, GEMINI_HOME: root + "/other-config" }), performance.now() + 5_000);
    if (!lease) process.exit(20);
    writeFileSync(readyPath, lease.agentName, "utf8");
    const timer = setInterval(async () => {
      if (!existsSync(releasePath)) return;
      clearInterval(timer);
      try {
        lease.adapter.namedAgentCarrier?.assertCurrent();
        await lease.release();
        process.exit(0);
      } catch (error) {
        console.error(error);
        process.exit(21);
      }
    }, 20);
  `;

  try {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript, root, readyPath, releasePath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });

    await waitForFile(readyPath);
    const agentName = (await readFile(readyPath, "utf8")).trim();
    assert.ok(agentName.startsWith("openclaw-antigravity-"));

    const lease = await acquire(root, attempt(SAFE_DENIES));
    assert.ok(lease);
    assert.equal(lease.agentName, agentName);
    const agentDir = join(root, ".gemini", "config", "agents", agentName);
    const definitionPath = join(agentDir, "agent.md");

    await lease.release();
    assert.equal(existsSync(definitionPath), true);

    writeFileSync(releasePath, "release", "utf8");
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    assert.equal(exitCode, 0, stderr);
    assert.equal(existsSync(agentDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-existing exact bundle without ANTIGRAVITY ownership marker is never deleted", async () => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-carrier-external-"));
  try {
    const seed = await acquire(root, attempt(SAFE_DENIES));
    assert.ok(seed);
    const agentDir = join(root, ".gemini", "config", "agents", seed.agentName);
    const artifactPaths = [join(agentDir, "agent.md")];
    const artifacts = await Promise.all(artifactPaths.map(async (path) => ({ path, content: await readFile(path, "utf8") })));
    await seed.release();
    assert.equal(existsSync(agentDir), false);

    for (const artifact of artifacts) {
      mkdirSync(dirname(artifact.path), { recursive: true, mode: 0o700 });
      writeFileSync(artifact.path, artifact.content, { encoding: "utf8", mode: 0o600 });
    }

    const lease = await acquire(root, attempt(SAFE_DENIES));
    assert.ok(lease);
    lease.adapter.namedAgentCarrier?.assertCurrent();
    await lease.release();

    for (const artifact of artifacts) assert.equal(existsSync(artifact.path), true);
    assert.equal(existsSync(join(agentDir, ".openclaw-antigravity-owner.json")), false);
    assert.equal(existsSync(join(agentDir, ".openclaw-antigravity-leases")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("system-only carrier has no policy plugin", async () => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-carrier-system-"));
  try {
    const lease = await acquire(root, attempt([], "SYSTEM ONLY"));
    assert.ok(lease);
    const agentDir = join(root, ".gemini", "config", "agents", lease.agentName);
    const content = await readFile(join(agentDir, "agent.md"), "utf8");
    assert.doesNotMatch(content, /plugins:|excludeDefaultComponents:|inheritCustomizations:/u);
    assert.equal(lease.nativePolicy, undefined);
    assert.equal(existsSync(join(agentDir, "plugins")), false);
    await lease.release();
    assert.equal(existsSync(agentDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("distinct system instructions produce distinct content-addressed carriers", async () => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-carrier-id-"));
  try {
    const first = await acquire(root, attempt(SAFE_DENIES, "SYSTEM A"));
    const second = await acquire(root, attempt(SAFE_DENIES, "SYSTEM B"));
    assert.ok(first && second);
    assert.notEqual(first.agentName, second.agentName);
    assert.notEqual(first.definitionIdentity, second.definitionIdentity);
    await first.release();
    await second.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
