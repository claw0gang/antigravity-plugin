# Antigravity user guide

Follow the [quick start](../README.md) for installation, the agent mapping and a first conversation.

## Before you start

Use the same OS account, home directory and CLI environment as the Gateway. Check `agy login --status` or sign in with `agy login` (`agy login --no-browser` on a headless host). Follow AGY’s own sign-in flow. Never paste a login code into chat. Run `agy --output-format json models` to check that this account sees models.

In `agy`, use `/projects` to manage local projects. Supply the exact AGY project ID, distinct from a Cloud billing project or a folder path. Each participating agent’s working directory must lie inside a folder of the configured AGY project. Use only authorized folders. If two agents need separate trust boundaries, keep their work separate.

| Requirement | Scope |
| --- | --- |
| OpenClaw | Package declares ≥2026.9.2 and Node ≥22.12.0. Use the [host’s own Node requirements](https://docs.openclaw.ai/install/node). For 2026.12.10 use Node 24.16+ on 24.x or ≥26.1.0. |
| AGY | Fresh-turn preflight starts at 1.1.28 and checks required flags. Named agent selection requires ≥1.3.4 plus a supported agent definition. Exact resume requires ≥1.5.20. Quota requires `agy usage` (≥1.5.22). |
| Tested combinations | OpenClaw 2026.12.10 in integration checks and 2026.12.6 in production, both with AGY 1.5.30. Package minima alone do not establish compatibility with the full feature set. |

## Installation checks

OpenClaw’s static scanner can flag the AGY launcher as `dangerous-exec`. It starts the configured executable with a separate argument list, shell execution disabled and the prompt on stdin. AGY itself can still run commands and edit files. Trust the executable and review the exact release and requested capabilities before accepting. If installation is blocked, inspect the [ClawHub audit and local policy](https://docs.openclaw.ai/cli/plugins/install) with your administrator. Keep safeguards in place.

## Configuration

The [example](../examples/openclaw.json5) shows the required fields for `main`. Add the same model mapping under each agent that needs AGY. Keep existing model entries and the primary model. The wildcard selects a runtime for matching IDs. It is never the model to request.

- If `plugins.allow` is in use, append `antigravity` without removing other plugins.
- Check `agents.defaults.modelPolicy.allow` and any agent-specific policy. Where restricted, have the administrator authorize the intended exact IDs, or `antigravity/*` if the whole provider is appropriate. Keep existing restrictions.
- The plugin setting `plugins.entries.antigravity.config.project` is required. Leave `newProject` off. No static model catalog, API key or generic CLI backend is needed.

The following settings are optional under the same `config` object.

| Key | Default | Use |
| --- | --- | --- |
| `command` | `agy` | Use an absolute executable path if the service PATH differs. |
| `mode` | `accept-edits` | Allows editing under AGY permissions. Choose `plan` for planning. |
| `printTimeout` | `30m` | Positive duration for a headless turn. |
| `sandbox` | `true` | Keep AGY sandboxing on. |
| `dangerouslySkipPermissions` | `false` | Keep off. Enabling it requests automatic tool approval. |
| `addDirs` | `[]` | Additional approved directories. Does not replace project membership. |
| `logFile` | unset | Optional writable log path. Protect logs as sensitive. |
| `agent` | unset | Native AGY agent name. Leave unset for ordinary OpenClaw subagents. Unsupported definitions are refused. |

## Sessions, effort and files

Choose an available `antigravity/<native-id>` in a new session. For Hydrogen Medium, **Off** in OpenClaw keeps the model’s native medium effort. Only choose an override offered for that model. AGY availability and effort options can change. Use a new chat to switch variants.

Continue by replying in the same chat. Keep the project, workspace, model and access policy stable. AGY resumes the original conversation. If a binding is stale or the original conversation is gone, preserve the old chat and start a new one. Legacy `antigravity-cli/*` conversations cannot be converted by renaming the provider.

For delegation, ask a parent with subagent tools to call `sessions_spawn` with the exact model, run mode and `cleanup: "keep"`. Let the parent yield and relay the completed result. Use `sessions_send` to the **same child session key** for follow-up. Starting another child creates a separate conversation.

Use absolute paths for AGY file tools. To test file delivery, ask for a small text file at an unused absolute path inside the authorized workspace and a Markdown link to it. For a child, ask the parent to return the file too. Download the attachment in the authenticated Control UI and check its contents. Inference on incoming images has not been qualified.

## Quota and diagnostics

`/agyusage` reads the Gateway account without inference. Only a Control UI administrator can use it. Anyone with access to that chat can read the saved result. Shared Usage, `/status` and `openclaw status --usage` omit AGY quota on the tested hosts. Run `openclaw antigravity usage --json` for the shell account. Reset times, plan and credit details depend on what AGY reports. Quota needs native login and does not work with a Gemini API key.

| Symptom | Check |
| --- | --- |
| Command missing or CLI not found | Verify plugin enablement, allowlist and the Gateway service’s executable path. Run `openclaw antigravity doctor`. It checks readiness without a model turn. Verify folder membership separately in AGY. |
| Empty model picker | A refresh can briefly return no rows even when ready. Wait about 15 seconds and reload. Retry `openclaw models list --agent main --provider antigravity --refresh`. Compare with the native inventory and check model policy. |
| “A runtime is not available” | Verify the selected agent’s `models["antigravity/*"].agentRuntime.id` is `antigravity`. Check for conflicting model-specific settings. Validate the config and try a new session. |
| Login, quota or project error | Check `agy login --status`, `agy usage --json` and `/projects` under the Gateway identity. Keep raw output private. |
| Interrupted turn | Inspect the chat and workspace before retrying. Work may already have happened. Wait for cancellation to settle. |

**Policy refusals.** AGY’s sandbox cannot enforce mandatory OpenClaw workspace-only access or managed host execution. Automatic host Git co-author attribution is unsupported. Requests can also stop when a tool restriction, required identity, custom endpoint or instruction cannot be preserved. Keep the policy intact and select a runtime that can enforce it. Do not widen permissions to clear an error.
