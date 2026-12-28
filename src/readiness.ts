import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { preflightAgyCapabilities } from "./cli/capability-preflight.js";
import { createInvocationScope } from "./cli/invocation-scope.js";
import type { AntigravityPluginConfig } from "./config.js";
import { discoverAgyModels } from "./harness/model-catalog.js";

/** Explicit operator diagnostic. Use the CLI caller's workspace and identity.
 * AGY owns folder membership and login. A successful listing proves neither. */
export async function inspectAntigravityReadiness(params: {
  config: AntigravityPluginConfig;
  workspaceDir?: string;
  signal?: AbortSignal;
}) {
  const { config, workspaceDir } = params;
  const report = {
    ready: false,
    runtime: "antigravity",
    workspace: "unavailable",
    project: config.project ? "configured" : "select a dedicated project in AGY",
    projectMembership: "verify workspace folders in AGY /projects",
    authentication: "managed by AGY",
    policy: "CLI readiness does not verify session policy. OpenClaw tool profiles and exec approvals do not control AGY's native shell.",
    version: null as string | null,
    models: null as number | null,
    stage: "workspace",
  };
  if (!workspaceDir || !isAbsolute(workspaceDir)) return report;
  try {
    if (!(await stat(workspaceDir)).isDirectory()) return report;
    report.workspace = "directory exists";
    report.stage = "project";
    if (!config.project) return report;
    report.stage = "capabilities";
    const scope = createInvocationScope({
      command: config.command, cwd: workspaceDir, purpose: "capability_probe",
      projectSelection: { project: config.project }, timeoutMs: 10_000,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const capabilities = await preflightAgyCapabilities({ scope, requiredFlags: ["--project"] });
    report.version = capabilities.version;
    report.stage = "catalog";
    report.models = (await discoverAgyModels({ scope })).length;
    if (report.models > 0) {
      report.stage = "cli-ready";
      report.ready = true;
    }
    return report;
  } catch {
    // Native diagnostics and filesystem errors may contain paths, account IDs or credentials.
    return report;
  }
}
