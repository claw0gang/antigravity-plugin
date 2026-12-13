# Antigravity for OpenClaw

Run Google’s Antigravity CLI (`agy`) in a main chat or as an ordinary OpenClaw subagent. OpenClaw manages the chat and delivers the result. AGY handles sign-in, reasoning and tools on the Gateway host.

## 1. Prepare AGY

Use a trusted, single-user environment. AGY can read and change files and run commands. Review the [service terms and data handling](NOTICE.md) before granting access.

Use a current [OpenClaw](https://docs.openclaw.ai/) and [install AGY](https://antigravity.google/docs/install/?tab=cli) on the Gateway host. Tested with OpenClaw 2026.12.6 and 2026.12.10 and AGY 1.5.30. As the **Gateway OS user**, run the following commands. Skip login if already signed in.

```sh
agy --version
agy login
agy
```

In AGY, open `/projects`. Create a dedicated local [project](https://antigravity.google/docs/projects/?tab=cli), add your OpenClaw agent’s workspace folder and copy the project ID. Exit AGY. Keep credentials in AGY.

## 2. Install or upgrade

Review the [capabilities and installation checks](docs/USER-GUIDE.md#installation-checks) before using `--accept-capabilities`. Choose one path on the Gateway host.

**New install** — Install the current ClawHub release.

```sh
openclaw plugins install clawhub:@claw0gang/antigravity --accept-capabilities
```

**Upgrade from 0.3.4** — Back up your configuration, let active runs finish and stop the Gateway through its service manager (`openclaw gateway stop` for a CLI-managed service). Keep your settings. Do not uninstall.

- The 0.3.4 instructions pinned `@0.3.4`. Updating by ID can keep that pin. To replace it with an exact 0.3.5 pin, use the following command. Here `--force` allows replacement of the installed plugin. Security checks still apply.

  ```sh
  openclaw plugins install clawhub:@claw0gang/antigravity@0.3.5 --force --accept-capabilities
  ```

- For an **unpinned** ClawHub install, preview the update and run the second command only if the target is the version you want. If the preview keeps the old pin, use the exact replacement command above.

  ```sh
  openclaw plugins update antigravity --dry-run
  openclaw plugins update antigravity --accept-capabilities
  ```

Run `openclaw plugins inspect antigravity` and confirm the intended version and ClawHub source. Check that your project and existing allowlists are intact before continuing.

## 3. Route your agent to AGY

Merge these fields into the active `openclaw.json`. Replace the project ID and use your agent’s ID in place of `main` if different. Keep other entries and settings. If you use `plugins.allow`, include `antigravity`. If a model allowlist applies, it must permit the selected ID. **Allowing a model alone does not select the runtime.** Set the mapping on the agent even if the model already appears in the picker.

```json5
{
  plugins: {
    entries: {
      antigravity: {
        enabled: true,
        config: { project: "YOUR-AGY-PROJECT-ID" },
      },
    },
  },
  agents: {
    entries: {
      main: {
        models: {
          "antigravity/*": { agentRuntime: { id: "antigravity" } },
        },
      },
    },
  },
}
```

Run `openclaw config validate` before starting or reloading. If the plugin is disabled, run `openclaw plugins enable antigravity --accept-capabilities`. Start a stopped Gateway through its service manager (`openclaw gateway start` for a CLI-managed service). A running Gateway normally applies installation directly. Then check readiness and the model list.

```sh
openclaw antigravity doctor
openclaw models list --agent main --provider antigravity --refresh
```

## 4. Try a chat

- **Main chat** — In Control UI, open **New session**, choose **main** and select an available model such as `antigravity/gemini-4-hydrogen-medium`. Leave thinking at **Off** to keep the model’s native effort. Send “Remember amber for this chat.” Then ask “What color did I give you?” in the same chat.
- **Subagent** — In a separate chat with an OpenClaw parent that can delegate, ask “Spawn one ordinary subagent using antigravity/gemini-4-hydrogen-medium. Ask it for a fruit, wait for completion and relay the answer. Keep the child for follow-up.” Then ask the parent to have that same child describe its fruit. Substitute an exact live model ID if needed.
- **Quota** — As a Gateway admin, send `/agyusage` alone in a private Control UI chat. It uses no model turn and the result stays in chat history. Alternatively run `openclaw antigravity usage` locally. Shared Usage and status views omit AGY quota.

If the picker is empty, wait briefly and refresh. See the [user guide](docs/USER-GUIDE.md) for policy limits, file delivery and troubleshooting, the [configuration example](examples/openclaw.json5) and [0.3.5 release notes](RELEASE-NOTES.md).
