import type { OpenClawPluginApi } from "./host/types.js";
import { resolveAntigravityPluginConfig } from "./config.js";
import { collectAgyUsage, type AgyUsageSnapshot } from "./usage.js";

const descriptor = {
  name: "antigravity",
  description: "Inspect Antigravity CLI readiness and account usage",
  hasSubcommands: true,
};

export function formatAgyUsage(snapshot: AgyUsageSnapshot): string {
  if (snapshot.error && !snapshot.plan) return snapshot.error;
  const lines = [snapshot.plan ? `Antigravity (${snapshot.plan})` : "Antigravity"];
  for (const window of snapshot.windows) {
    const percent = 100 - window.usedPercent;
    const remaining = percent > 0 && percent < 0.01 ? "<0.01"
      : percent > 99.99 && percent < 100 ? ">99.99" : Number(percent.toFixed(2));
    const reset = window.resetAt === undefined ? "" : ` · resets ${new Date(window.resetAt).toISOString()}`;
    lines.push(`${window.groupLabel} · ${window.label}: ${remaining}% remaining${reset}`);
  }
  if (snapshot.error) lines.push(snapshot.error);
  if (snapshot.summary) lines.push(snapshot.summary);
  for (const bill of snapshot.billing ?? []) {
    if (bill.type === "balance") lines.push(`${bill.label}: ${bill.amount} ${bill.unit}`);
  }
  return lines.join("\n");
}

// The command reads the Gateway operator's CLI account. Keep it off external channels.
export function registerAntigravityUsageCommand(api: OpenClawPluginApi, command: string): void {
  api.registerCommand?.({
    name: "agyusage",
    description: "Show Antigravity quota and resets for the Gateway login (admin, private chat recommended)",
    channels: ["webchat"],
    requireAuth: true,
    requiredScopes: ["operator.admin"],
    async handler(ctx) {
      if (ctx.channel !== "webchat" || !ctx.isAuthorizedSender || !ctx.gatewayClientScopes?.includes("operator.admin")) {
        return { text: "AGY usage requires an administrator in Control UI." };
      }
      const snapshot = await collectAgyUsage({ command });
      return { text: formatAgyUsage(snapshot) };
    },
  });
}

export function registerAntigravityUsageCli(api: OpenClawPluginApi): void {
  api.registerCli?.(({ program, config, workspaceDir }) => {
    const root = program.command(descriptor.name).description(descriptor.description);
    const pluginConfig = () => resolveAntigravityPluginConfig(config.plugins?.entries?.antigravity?.config);
    root.command("usage").description("Read local AGY quotas (Gateway admins can use /agyusage in private Control UI chat)")
      .option("--json", "Print the normalized usage snapshot as JSON")
      .action(async (options: { json?: boolean }) => {
        const snapshot = await collectAgyUsage({
          command: pluginConfig().command, ...(workspaceDir ? { cwd: workspaceDir } : {}),
        });
        process.stdout.write((options.json ? JSON.stringify(snapshot) : formatAgyUsage(snapshot)) + "\n");
        if (snapshot.error) process.exitCode = 1;
      });
    root.command("doctor").description("Check the CLI, selected workspace directory and model inventory")
      .action(async () => {
        const { inspectAntigravityReadiness } = await import("./readiness.js");
        const report = await inspectAntigravityReadiness({
          config: pluginConfig(), ...(workspaceDir ? { workspaceDir } : {}),
        });
        process.stdout.write(JSON.stringify(report) + "\n");
        if (!report.ready) process.exitCode = 1;
      });
  }, { descriptors: [descriptor] });
}
