# Service and license notice

This independent integration by claw0gang is licensed under the [MIT license](LICENSE). Google supplies Antigravity CLI separately. Google, OpenClaw and model providers do not sponsor or endorse this project. Their trademarks, software and services remain subject to their own terms.

Review [Google’s terms](https://antigravity.google/terms), the [FAQ](https://antigravity.google/docs/faq/) and your account and organization rules before delegating work. Use AGY’s own login. Do not extract credentials, share individual subscriptions or use the integration as a raw inference proxy.

## What runs and where data goes

- The plugin runs inside OpenClaw. It starts the configured local executable for discovery, diagnostics, usage and model turns. The child process receives the Gateway user’s environment and working directory. Limit inherited secrets. Keep the executable, configuration and PATH under trusted control.
- The plugin sends the request to AGY over stdin. AGY can use network services, read and change files and run commands. Prompts, instructions, file contents, paths, tool results and metadata can reach Google and upstream model providers. Check their retention and training controls.
- When needed, the plugin writes a temporary named agent definition with instructions and tool settings under `~/.gemini/config/agents` and uses lock files in AGY’s configuration area. It checks ownership before cleanup. An interrupted process can leave files behind.
- AGY manages its credentials and native conversation history. OpenClaw stores chat content, session bindings and delivery records. Attachments and quota replies can be visible to others with chat access. Protect logs, transcripts and downloads.

Keep AGY sandboxing enabled, permission skipping disabled and project folders narrow. OpenClaw tool approvals cannot mediate AGY’s shell. See [policy limits](docs/USER-GUIDE.md#configuration-compatibility-on-openclaw-20261222).
