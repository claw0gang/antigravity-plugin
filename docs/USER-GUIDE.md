# Antigravity user guide

Follow the [quick start](../README.md) for installation, the agent mapping and a first conversation.

## Before you start

Use the same OS account, home directory and CLI environment as the Gateway. Check `agy login --status` or sign in with `agy login` (`agy login --no-browser` on a headless host). Follow AGY’s own sign-in flow. Never paste a login code into chat. Run `agy --output-format json models` to check that this account sees models.

In `agy`, use `/projects` to manage local projects. Supply the exact AGY project ID, distinct from a Cloud billing project or a folder path. Each participating agent’s working directory must lie inside a folder of the configured AGY project. Use only authorized folders. If two agents need separate trust boundaries, keep their work separate.

| Requirement | Scope |
| --- | --- |
| OpenClaw | Package declares ≥2026.9.2 and Node ≥22.12.0. Use the [host’s own Node requirements](https://docs.openclaw.ai/install/node). For 2026.12.22 use Node 24.16+ on 24.x or ≥26.1.0. |
| AGY | Fresh-turn preflight starts at 1.1.28 and checks required flags. Plugin-generated agent definitions require ≥1.3.4 for reliable missing-agent detection. Exact resume requires ≥1.5.20. Quota requires `agy usage` (≥1.5.22). |
| Tested combinations | With OpenClaw 2026.12.22 and AGY 1.6.4, this runtime passed direct and child qualification on Linux x64 (Node 24.24.0). A targeted Linux ARM64 smoke test (Node 26.15.1) passed for direct chat, child delivery and continuation. Full ARM64 qualification remains open. |

For subscription-only use, verify the intended Google account, included Gemini capacity in `agy usage` and AI Credits disabled in `/credits`. Check inherited overages. Do not configure API keys or paid fallbacks. If these conditions cannot be verified, stop before sending a prompt.

## Installation checks

OpenClaw’s static scanner can flag the AGY launcher as `dangerous-exec`. It starts the configured executable with a separate argument list, shell execution disabled and the prompt on stdin. AGY itself can still run commands and edit files. Trust the executable and review the exact release and requested capabilities before accepting. If installation is blocked, inspect the [ClawHub audit and local policy](https://docs.openclaw.ai/cli/plugins/install) with your administrator. Keep safeguards in place.

The plugin runs inside the Gateway and starts an existing CLI. It does not install AGY. See the [notice](../NOTICE.md) for inherited environment access, temporary agent definitions, storage and data sent to providers. Review the [ClawHub listing](https://clawhub.ai/claw0gang/plugins/antigravity) and verify the exact publisher and version before using `--accept-capabilities`. This accepts the declared capabilities. Do not override a policy refusal.

### Upgrade from 0.3.5

On OpenClaw 2026.12.22, check the existing enablement and plugin policy first. For an unpinned ClawHub installation, preview with `openclaw plugins update antigravity --dry-run`. If the plugin is enabled and authorized, the preview selects the intended release and you accept its capabilities, use `openclaw plugins update antigravity --accept-capabilities`. For a pin, use the [exact replacement command](../README.md#install-or-upgrade). Do not uninstall or reset existing sessions. Recheck enablement, source, project and allowlists. For a CLI-managed service, use `openclaw gateway stop` after draining turns and `openclaw gateway start` after validation.

## Configuration

The [example](../examples/openclaw.json5) sets a dedicated AGY primary on `main`. For delegation only, keep your current parent primary and copy the `models` mapping to the target agent. Preserve unrelated entries. The wildcard selects a runtime for matching IDs. It is never the model to request.

- Verify existing `plugins.allow` and `plugins.deny` permit the plugin before installation. Keep access lists and intentionally disabled entries intact. The documented `--no-enable` flag prevents the installer from changing these lists.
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
| `agent` | unset | Leave unset. The packaged runtime rejects operator-selected native agent names. OpenClaw children use the parent’s session tools. |

### Configuration compatibility on OpenClaw 2026.12.22

| Requirement | Guidance |
| --- | --- |
| Direct chat | Use one trusted operator and a dedicated AGY project. Set an exact permitted model and `fallbacks: []`. Review native permissions, hooks and servers. |
| Ordinary child | Keep the tool-capable parent as primary. Permit the exact child model on the target agent. An isolated conversation still shares its authorized filesystem. |
| Workspace-only, required OpenClaw sandbox, guarded or read-only execution | Unsupported. Keep the restriction and choose a runtime that enforces it. The AGY sandbox provides different guarantees. |
| Mandatory shell denial or host approvals | Unsupported. Host profiles and exec settings alone can still leave native commands available. An explicit inherited deny may cause refusal before launch. |

## Sessions, effort and files

Choose an available `antigravity/<native-id>` in a new session. Keep the native variant. Hydrogen Low ran at low effort with no override. If the UI shows **Off**, this leaves native effort in place. Explicit UI effort switching remains unverified. AGY availability and effort options can change. Use a new chat to switch variants.

Continue by replying in the same chat. Keep the project, workspace, model and access policy stable. AGY resumes the bound conversation. The binding cannot verify the signed-in account or project membership. Check both again if the environment changes. If a binding is stale or the original conversation is gone, preserve the old chat and start a new one. Legacy `antigravity-cli/*` conversations cannot be converted by renaming the provider.

For example, an authorized OpenClaw parent can call `sessions_spawn` with `task: "Return one fruit name"`, `model: "antigravity/gemini-4-hydrogen-low"` (if available), `runtime: "subagent"`, `mode: "run"`, `context: "isolated"` and `cleanup: "keep"`. Have the parent call `sessions_yield` and relay the completed result. Use `sessions_send` to the **same child session key** with `mode: "followup"`, `timeoutSeconds: 0` and the new message, then yield again. Starting another child creates a separate conversation.

The parent needs OpenClaw's own session tools. AGY's internal helpers cannot create OpenClaw sessions. On OpenClaw 2026.12.22, Gateway `tools.invoke` applies additional HTTP tool restrictions even over loopback. A child can inherit them. Keep the Gateway defaults and use the admitted parent's tools.

Check `/subagents list`, `/subagents info 1` and the child history before continuing. OpenClaw can accept a spawn and deliver a failure notice even when the child never reached AGY. See [tool policy refusals](#tool-policy-refusals).

Use absolute paths for AGY file tools. To test file delivery, ask for a small text file at an unused absolute path inside the authorized workspace and a Markdown link to it. For a child, ask the parent to return the file too. Download the attachment in the authenticated Control UI and check its contents. Incoming images passed as model inputs are unsupported. The packaged runtime lacks a qualified media adapter and rejects them before inference.

## Quota and diagnostics

`/agyusage` reads the Gateway account without inference. Only a Control UI administrator can use it. Anyone with access to that chat can read the saved result. Shared Usage, `/status` and `openclaw status --usage` omit AGY quota on the tested hosts. Run `openclaw antigravity usage --json` for the shell account. Reset times, plan and credit details depend on what AGY reports. Quota needs native login and does not work with a Gemini API key.

| Symptom | Check |
| --- | --- |
| Command missing or CLI not found | Verify plugin enablement, allowlist and the Gateway service’s executable path. Run `openclaw antigravity doctor`. It checks readiness without a model turn. Verify folder membership separately in AGY. |
| Empty model picker | A refresh can briefly return no rows even when ready. Wait about 15 seconds and reload. Retry `openclaw models list --agent main --provider antigravity --refresh`. Compare with the native inventory and check model policy. |
| “A runtime is not available” | Verify the selected agent’s `models["antigravity/*"].agentRuntime.id` is `antigravity`. Check for conflicting model-specific settings. Validate the config and try a new session. |
| Login, quota or project error | Check `agy login --status`, `agy usage --json` and `/projects` under the Gateway identity. Keep raw output private. |
| Interrupted turn | Inspect the chat and workspace before retrying. Work may already have happened. Wait for cancellation to settle. |
| Native tool policy changed or is unproven | The resumed conversation's tool permissions could not be matched. Preserve the conversation and check the original policy and owner. A refusal before launch applies only to that attempt. |

### Tool policy refusals

`pluginHarnessToolPolicyRestricted:tool_policy` means the plugin refused this launch before AGY inference. Supported denials, including built-in child restrictions, can pass. A refusal can occur when OpenClaw cannot resolve a tool name or AGY cannot enforce a restriction.

1. Check the effective policy for the session, including global `tools.deny`, `agents.entries.<agentId>.tools.deny` and, for children, inherited restrictions and `tools.subagents.tools.deny`.
2. Check whether an installed, enabled and permitted plugin declares each plugin tool in its manifest. A name from a disabled or uninstalled plugin can still block launch.
3. Remove only references the operator confirms are obsolete and intends to retire. Never enable a retired plugin just to resolve a name. Keep required restrictions and use a runtime where OpenClaw mediates the affected tools if AGY cannot enforce them.

**Policy limits.** A ready CLI can still fail session admission. OpenClaw tool profiles and `tools.exec` approvals govern host tools. Even `tools.profile: "minimal"` or `tools.exec.mode: "deny"` alone can leave AGY's native shell available. If commands must be blocked or individually approved by OpenClaw, select a runtime that mediates them.

Do not treat `plan`, a dedicated project or a prompt as confinement. The plugin does not expose OpenClaw tools or OpenClaw-configured MCP servers to AGY. Review AGY’s own servers, hooks and customizations separately. Automatic host Git co-author attribution is unsupported. Keep the policy intact and select a compatible runtime if a tool restriction, required identity, custom endpoint or instruction cannot be preserved.
