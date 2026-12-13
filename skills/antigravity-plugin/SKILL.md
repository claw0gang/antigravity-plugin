---
name: antigravity-plugin
description: Delegate to Google Antigravity CLI through an ordinary OpenClaw subagent and continue its session.
user-invocable: false
---

# Antigravity subagents

- Use `sessions_spawn` with the requested, available `antigravity/<native-id>`. Keep the child for follow-up when needed. Never silently switch models or invoke AGY directly to manage a child.
- Yield to OpenClaw for completion, then relay the result and any requested attachment. Continue with `sessions_send` to the original child session key.
- Use absolute paths within the authorized workspace / AGY project scope. Configuration is persistent. Preserve the caller’s restrictions. Report policy, sandbox, permission or runtime failures without expanding access or changing configuration.
- The `antigravity/*` mapping selects the runtime. Legacy `antigravity-cli/*` sessions need a new chat.

[User guide](https://github.com/claw0gang/antigravity-plugin/blob/main/docs/USER-GUIDE.md)
