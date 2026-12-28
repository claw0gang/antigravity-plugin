# Antigravity for OpenClaw

Use Google Antigravity CLI (`agy`) in a chat or as an OpenClaw child agent. Continue the same conversation, return files and check quota.

**AGY runs as the Gateway user.** It can read and edit files, run commands and send task data to Google and model providers. OpenClaw exec approvals do not control AGY’s shell. If you require workspace-only access, read-only work or host approvals, keep those policies and use a runtime that enforces them. [Data and permissions](NOTICE.md)

## Prepare AGY

1. As the Gateway OS user, check [AGY](https://antigravity.google/docs/install/?tab=cli) with `agy login --status`. Reuse the intended login. Run `agy login` only if signed out.
2. Open `agy` and use `/projects` to create a dedicated local project containing only the intended agent workspace. Copy its project ID. Keep only intended hooks, MCP servers and customizations.
3. Check `agy models` and `agy usage`. For subscription-only use, verify included quota, disable credits and overages, and avoid API credentials and paid fallbacks.

## Install or upgrade

Review the [installation checks](docs/USER-GUIDE.md#installation-checks) and confirm authorization first. Stop if `plugins.deny` blocks `antigravity` or an active `plugins.allow` excludes it. For upgrades, back up configuration and drain active runs. Choose one command after 0.3.6 is available on ClawHub.

```sh
# New install
openclaw plugins install clawhub:@claw0gang/antigravity@0.3.6 --no-enable --accept-capabilities
```

```sh
# Replace an existing 0.3.5 ClawHub install, including a version pin
openclaw plugins install clawhub:@claw0gang/antigravity@0.3.6 --force --no-enable --accept-capabilities
```

On OpenClaw 2026.12.22, `--no-enable` preserves enablement and access lists. `--force` replaces the installed copy. Confirm source and version with `openclaw plugins inspect antigravity`.

## Configure the agent

Merge into `openclaw.json` only for authorized use. Preserve intentionally disabled entries. Replace the project ID and adjust `main` to the target agent. Verify model policy permits the exact model. The wildcard routes models to the runtime.

```json5
{
  plugins: { entries: { antigravity: {
    enabled: true,
    config: { project: "YOUR-AGY-PROJECT-ID", sandbox: true,
      dangerouslySkipPermissions: false, addDirs: [] }
  } } },
  agents: { entries: { main: {
    models: { "antigravity/*": { agentRuntime: { id: "antigravity" } } }
  } } }
}
```

Run `openclaw config validate`, apply the configuration through your Gateway service manager and run `openclaw antigravity doctor`.

**Tool deny lists.** A chat or child can stop before inference if OpenClaw cannot identify a denied tool or AGY cannot enforce a restriction. Keep required protections and [check the effective policy](docs/USER-GUIDE.md#tool-policy-refusals).

- **Direct chat** — Choose an available model such as `antigravity/gemini-4-hydrogen-low` in a new session. Keep native effort. For a dedicated primary with no fallback, see the [example](examples/openclaw.json5).
- **Child** — Keep a tool-capable OpenClaw parent as primary. Ask it to spawn the exact model in isolated run mode, keep the child, yield and relay the verified result. Continue via the same child key. This plugin provides no OpenClaw tool or MCP bridge to AGY.
- **Quota** — Send `/agyusage` in a private admin Control UI chat. Shared Usage shows activity without AGY quota.

[User guide](docs/USER-GUIDE.md) · [Release notes](RELEASE-NOTES.md)
