import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

import type { AgentHarnessAttemptParamsV2 } from "../host/types.js";
import {
  antigravityInstructionDigest,
  collectAntigravitySystemInstructions,
  type AntigravityContextAdapter,
} from "./context-projection.js";
import {
  ANTIGRAVITY_AGY_CARRIER_TOOLS,
  deriveAgyCarrierTools,
  normalizeQualifiedSafeDeniedTools,
  requiresAgyToolSelection,
} from "./tool-policy.js";

const MAX_CARRIER_BYTES = 256 * 1024;
const AGENT_PREFIX = "openclaw-antigravity-";
const OWNER_FILE = ".openclaw-antigravity-owner.json";
const LEASE_DIR = ".openclaw-antigravity-leases";
const LOCK_ROOT = ".openclaw-antigravity-locks";
const LOCK_WAIT_MS = 5_000;
const LOCK_POLL_MS = 10;

type CarrierFile = {
  path: string;
  content: string;
};

type CarrierRecord = {
  agentDir: string;
  bundleDigest: string;
  file: CarrierFile;
  ownerPath?: string;
  ownerContent?: string;
  leaseDir?: string;
  leasePath?: string;
  leaseContent?: string;
  lockRoot: string;
  agentName: string;
};

export type AntigravityNativeAgentCarrierLease = {
  agentName: string;
  definitionIdentity: string;
  safeDeniedTools: readonly string[];
  /** Exact effective selection contract required of this conversation. */
  nativePolicy?: string;
  adapter: AntigravityContextAdapter;
  release: () => Promise<void>;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function resolveCarrierHome(env: NodeJS.ProcessEnv): string {
  // AGY named-agent discovery uses HOME/.gemini even when GEMINI_HOME
  // selects a different native configuration/credential root.
  const home = env.HOME;
  if (!home || !isAbsolute(home)) {
    throw new Error("ANTIGRAVITY native carrier requires an absolute prepared HOME");
  }
  const resolved = resolve(home);
  assertDirectoryNoSymlink(resolved, "AGY prepared HOME");
  const canonical = realpathSync(resolved);
  const uid = process.getuid?.();
  if (uid !== undefined && lstatSync(canonical).uid !== uid) {
    throw new Error("ANTIGRAVITY native carrier HOME must belong to the executing identity");
  }
  return canonical;
}

function assertDirectoryNoSymlink(path: string, label: string) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label} must be a real directory`);
  }
  return stat;
}

function ensureDirectory(path: string, label: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  assertDirectoryNoSymlink(path, label);
}

function readExactRegularFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CARRIER_BYTES) {
      throw new Error("ANTIGRAVITY native carrier requires a bounded regular file");
    }
    const raw = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < raw.length) {
      const count = readSync(fd, raw, length, raw.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== stat.size) throw new Error("ANTIGRAVITY native carrier changed during read");
    return raw.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}

function installExactFile(path: string, content: string): void {
  if (Buffer.byteLength(content, "utf8") > MAX_CARRIER_BYTES) {
    throw new Error("ANTIGRAVITY native carrier definition exceeds the bounded size limit");
  }
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const data = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < data.length) offset += writeSync(fd, data, offset);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function validateExactFile(file: CarrierFile): void {
  if (readExactRegularFile(file.path) !== file.content) {
    throw new Error("ANTIGRAVITY native policy carrier changed before launch");
  }
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function withCarrierLock<T>(lockRoot: string, agentName: string, action: () => T, options?: {
  signal?: AbortSignal;
  deadline: number;
  assertActive: () => void;
}): Promise<T> {
  ensureDirectory(lockRoot, "ANTIGRAVITY carrier lock root");
  const lockDir = join(lockRoot, `${agentName}.lock`);
  const ownerPath = join(lockDir, "owner.json");
  const token = randomUUID();
  const ownerContent = `${JSON.stringify({ pid: process.pid, token })}\n`;
  const deadline = Math.min(performance.now() + LOCK_WAIT_MS, options?.deadline ?? Infinity);

  while (true) {
    options?.signal?.throwIfAborted();
    options?.assertActive();
    if (performance.now() >= deadline) throw new Error("ANTIGRAVITY timed out acquiring native carrier filesystem lock");
    try {
      mkdirSync(lockDir, { mode: 0o700 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      // Another process can replace this pathname between observation and unlink.
      // Only the creator removes a lock; contention expires without stealing it.
      await delay(Math.min(LOCK_POLL_MS, deadline - performance.now()), undefined, options?.signal ? { signal: options.signal } : {});
      continue;
    }

    try {
      installExactFile(ownerPath, ownerContent);
    } catch (error) {
      try { rmdirSync(lockDir); } catch {}
      throw error;
    }
    break;
  }

  try {
    return action();
  } finally {
    try {
      if (readExactRegularFile(ownerPath) === ownerContent) {
        unlinkSync(ownerPath);
        rmdirSync(lockDir);
      }
    } catch {}
  }
}

function yamlToolList(tools: readonly string[]): string {
  return tools.map((tool) => `  - ${tool}`).join("\n");
}

function buildCarrierDefinition(params: {
  agentName: string;
  systemPrompt?: string;
  tools: readonly string[];
  selectTools: boolean;
}): string {
  const body = params.systemPrompt ?? "";
  return [
    "---",
    `name: ${params.agentName}`,
    "description: Ephemeral OpenClaw policy and system-instruction carrier managed by ANTIGRAVITY.",
    "mainAgent: true",
    "subagent: false",
    "hidden: true",
    "inheritMcp: false",
    ...(params.selectTools ? ["inheritCustomizations: false", "excludeDefaultComponents: true"] : []),
    "model: inherit",
    "commandExecutionPolicy: sandbox",
    "tools:",
    yamlToolList(params.tools),
    "---",
    body,
  ].join("\n");
}

function parseOwnershipMarker(path: string, bundleDigest: string): string | undefined {
  if (!existsSync(path)) return undefined;
  let parsed: { schema?: unknown; bundleDigest?: unknown; ownerToken?: unknown };
  try {
    parsed = JSON.parse(readExactRegularFile(path)) as typeof parsed;
  } catch {
    throw new Error("ANTIGRAVITY native carrier ownership marker is invalid");
  }
  if (
    parsed.schema !== "antigravity-native-carrier-owner/v1" ||
    parsed.bundleDigest !== bundleDigest ||
    typeof parsed.ownerToken !== "string" ||
    !parsed.ownerToken
  ) {
    throw new Error("ANTIGRAVITY native carrier ownership marker is invalid");
  }
  return `${JSON.stringify(parsed)}\n`;
}

function pruneDeadLeases(leaseDir: string): void {
  for (const name of readdirSync(leaseDir)) {
    const path = join(leaseDir, name);
    let parsed: { pid?: unknown } | undefined;
    try {
      parsed = JSON.parse(readExactRegularFile(path)) as { pid?: unknown };
    } catch {
      continue;
    }
    if (typeof parsed.pid === "number" && !processIsAlive(parsed.pid)) {
      try { unlinkSync(path); } catch {}
    }
  }
}

function cleanupOwnedBundle(record: CarrierRecord): void {
  try {
    if (!record.ownerPath || !record.ownerContent || !record.leaseDir) return;
    if (readExactRegularFile(record.ownerPath) !== record.ownerContent) return;
    validateExactFile(record.file);
    if (readdirSync(record.leaseDir).length !== 0) return;

    unlinkSync(record.file.path);
    unlinkSync(record.ownerPath);
    rmdirSync(record.leaseDir);
    rmdirSync(record.agentDir);
  } catch {
    // Cleanup is best-effort. Never mask the native attempt result; any surviving
    // lease/bundle remains fail-closed and can be reconciled by a later owner.
  }
}

export async function acquireAntigravityNativeAgentCarrier(
  attempt: AgentHarnessAttemptParamsV2,
  getEnvironment: () => NodeJS.ProcessEnv,
  deadline: number,
): Promise<AntigravityNativeAgentCarrierLease | undefined> {
  const safeDeniedTools = normalizeQualifiedSafeDeniedTools(
    attempt.pluginHarnessToolPolicySafeDeniedTools,
  );
  const instructions = collectAntigravitySystemInstructions(attempt);
  const systemPrompt = instructions.map(({ contentOrResource }) =>
    "content" in contentOrResource ? contentOrResource.content : "").join("\n\n") || undefined;
  if (safeDeniedTools.length === 0 && systemPrompt === undefined) return undefined;

  attempt.abortSignal?.throwIfAborted();
  attempt.hostCapabilities.assertActive();
  const selectTools = requiresAgyToolSelection(safeDeniedTools);
  const tools = deriveAgyCarrierTools(safeDeniedTools);
  if (safeDeniedTools.includes("view_image") && attempt.images?.length) {
    throw new Error("ANTIGRAVITY image input conflicts with the effective image-tool deny");
  }
  // The fingerprint describes effective grants, independent of host-only deny
  // names and system text. A resumed AGY conversation retains its original set.
  const nativePolicy = selectTools ? `agy-tool-selection-v1:${sha256(JSON.stringify({
    tools, excludeDefaultComponents: true, inheritCustomizations: false, inheritMcp: false,
  }))}` : undefined;
  // Preserve identities for the existing unrestricted/system-only carrier.
  const identitySeed = JSON.stringify({
    schema: selectTools ? "antigravity-openclaw-native-carrier/v3" : "antigravity-openclaw-native-carrier/v2",
    safeDeniedTools,
    deniedAgyTools: [],
    systemPrompt: systemPrompt ?? null,
    tools: selectTools ? tools : ANTIGRAVITY_AGY_CARRIER_TOOLS,
    policyPlugin: null,
    ...(nativePolicy ? { nativePolicy } : {}),
  });
  const digest = sha256(identitySeed);
  const agentName = `${AGENT_PREFIX}${digest.slice(0, 32)}`;
  const agentContent = buildCarrierDefinition({
    agentName, tools, selectTools,
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
  });
  const bundleDigest = sha256(JSON.stringify([{ relativePath: "agent.md", content: agentContent }]));
  const definitionIdentity = `agy-agent-bundle-v2:${bundleDigest}`;

  const environment = getEnvironment();
  const home = resolveCarrierHome(environment);
  const geminiHome = join(home, ".gemini");
  ensureDirectory(geminiHome, "AGY customization root");
  const configDir = join(geminiHome, "config");
  ensureDirectory(configDir, "AGY config root");
  const agentsDir = join(configDir, "agents");
  ensureDirectory(agentsDir, "AGY agent root");
  const lockRoot = join(configDir, LOCK_ROOT);
  const agentDir = join(agentsDir, agentName);
  const file = { path: join(agentDir, "agent.md"), content: agentContent };
  // Lock, check and retire a lease only in the same actual discovery root.
  ensureDirectory(lockRoot, "ANTIGRAVITY carrier lock root");
  const roots = [home, geminiHome, configDir, agentsDir, lockRoot].map(path => ({
    path, identity: assertDirectoryNoSymlink(path, "AGY native carrier root"),
  }));
  const assertRootCurrent = () => {
    if (resolveCarrierHome(environment) !== home) {
      throw new Error("ANTIGRAVITY native carrier HOME changed");
    }
    for (const { path, identity } of roots) {
      const current = assertDirectoryNoSymlink(path, "AGY native carrier root");
      if (current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new Error("ANTIGRAVITY native carrier root changed");
      }
    }
  };
  assertRootCurrent();

  const record: CarrierRecord = await withCarrierLock(lockRoot, agentName, () => {
    assertRootCurrent();
    if (existsSync(agentDir)) {
      assertDirectoryNoSymlink(agentDir, "ANTIGRAVITY generated agent directory");
      validateExactFile(file);
      const ownerPath = join(agentDir, OWNER_FILE);
      const ownerContent = parseOwnershipMarker(ownerPath, bundleDigest);
      if (!ownerContent) {
        return { agentDir, bundleDigest, file, lockRoot, agentName } satisfies CarrierRecord;
      }
      const leaseDir = join(agentDir, LEASE_DIR);
      assertDirectoryNoSymlink(leaseDir, "ANTIGRAVITY native carrier lease directory");
      pruneDeadLeases(leaseDir);
      const leaseToken = randomUUID();
      const leasePath = join(leaseDir, `${process.pid}-${leaseToken}.json`);
      const leaseContent = `${JSON.stringify({ pid: process.pid, token: leaseToken, bundleDigest })}\n`;
      installExactFile(leasePath, leaseContent);
      return {
        agentDir,
        bundleDigest,
        file,
        ownerPath,
        ownerContent,
        leaseDir,
        leasePath,
        leaseContent,
        lockRoot,
        agentName,
      } satisfies CarrierRecord;
    }

    mkdirSync(agentDir, { mode: 0o700 });
    try {
      installExactFile(file.path, file.content);

      const ownerPath = join(agentDir, OWNER_FILE);
      const ownerContent = `${JSON.stringify({
        schema: "antigravity-native-carrier-owner/v1",
        bundleDigest,
        ownerToken: randomUUID(),
      })}\n`;
      installExactFile(ownerPath, ownerContent);

      const leaseDir = join(agentDir, LEASE_DIR);
      mkdirSync(leaseDir, { mode: 0o700 });
      const leaseToken = randomUUID();
      const leasePath = join(leaseDir, `${process.pid}-${leaseToken}.json`);
      const leaseContent = `${JSON.stringify({ pid: process.pid, token: leaseToken, bundleDigest })}\n`;
      installExactFile(leasePath, leaseContent);

      return {
        agentDir,
        bundleDigest,
        file,
        ownerPath,
        ownerContent,
        leaseDir,
        leasePath,
        leaseContent,
        lockRoot,
        agentName,
      } satisfies CarrierRecord;
    } catch (error) {
      try { unlinkSync(file.path); } catch {}
      try { unlinkSync(join(agentDir, OWNER_FILE)); } catch {}
      try {
        const leaseDir = join(agentDir, LEASE_DIR);
        for (const entry of existsSync(leaseDir) ? readdirSync(leaseDir) : []) {
          try { unlinkSync(join(leaseDir, entry)); } catch {}
        }
        rmdirSync(leaseDir);
      } catch {}
      try { rmdirSync(agentDir); } catch {}
      throw error;
    }
  }, {
    deadline,
    assertActive: () => { attempt.hostCapabilities.assertActive(); assertRootCurrent(); },
    ...(attempt.abortSignal ? { signal: attempt.abortSignal } : {}),
  });

  const assertCurrent = () => {
    assertRootCurrent();
    assertDirectoryNoSymlink(record.agentDir, "ANTIGRAVITY generated agent directory");
    if (record.leaseDir) assertDirectoryNoSymlink(record.leaseDir, "ANTIGRAVITY native carrier lease directory");
    validateExactFile(record.file);
    if (record.ownerPath && record.ownerContent && record.leasePath && record.leaseContent) {
      if (readExactRegularFile(record.ownerPath) !== record.ownerContent) {
        throw new Error("ANTIGRAVITY native policy carrier changed before launch");
      }
      if (readExactRegularFile(record.leasePath) !== record.leaseContent) {
        throw new Error("ANTIGRAVITY native policy carrier lease changed before launch");
      }
    }
  };
  assertCurrent();

  const preserved = instructions.map(instruction => ({
    originRef: instruction.originRef,
    requirementDigest: antigravityInstructionDigest(instruction),
  }));

  let released = false;
  return {
    agentName,
    definitionIdentity,
    safeDeniedTools,
    ...(nativePolicy ? { nativePolicy } : {}),
    adapter: {
      namedAgentCarrier: {
        agentName,
        definitionIdentity,
        supportedPhases: ["fresh", "resume"],
        preserved,
        assertCurrent,
      },
    },
    release: async () => {
      if (released) return;
      released = true;
      if (!record.leasePath || !record.leaseContent || !record.leaseDir) return;
      try {
        assertRootCurrent();
        await withCarrierLock(record.lockRoot, record.agentName, () => {
          assertRootCurrent();
          assertDirectoryNoSymlink(record.agentDir, "ANTIGRAVITY generated agent directory");
          assertDirectoryNoSymlink(record.leaseDir!, "ANTIGRAVITY native carrier lease directory");
          try {
            if (readExactRegularFile(record.leasePath!) === record.leaseContent) unlinkSync(record.leasePath!);
          } catch {}
          try { pruneDeadLeases(record.leaseDir!); } catch {}
          cleanupOwnedBundle(record);
        }, { deadline: Infinity, assertActive: assertRootCurrent });
      } catch {
        // Release is best-effort and must not replace the attempt terminal result.
      }
    },
  };
}
