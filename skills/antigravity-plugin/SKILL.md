---
name: antigravity-plugin
description: Delegate a task to an Antigravity child through OpenClaw session tools and continue that same child.
user-invocable: false
---

# Antigravity subagents

For requested delegation, use the parent’s admitted OpenClaw tools. Preserve the requested model, effort, permissions and working directory. Use absolute paths within the authorized workspace / AGY project scope.

1. Call `sessions_spawn` once with the task, exact available `antigravity/<native-id>`, `runtime: "subagent"`, `mode: "run"`, `context: "isolated"` and `cleanup: "keep"`. Retain the returned child session key and run ID.
2. Call `sessions_yield`. Verify successful completion for that run before relaying the actual answer and requested attachments. Never report success from a spawn acknowledgement or failure notice.
3. For follow-up, use `sessions_send` with the original child key, `mode: "followup"`, `timeoutSeconds: 0` and the new message. Yield again and verify the new completion.

Report blocked or uncertain outcomes. Never replay uncertain work, substitute another model, run AGY directly or use Gateway `tools.invoke`. Configuration is persistent. Leave it unchanged. `antigravity/*` is a routing pattern. Legacy `antigravity-cli/*` sessions require a new chat.

[User guide](https://github.com/claw0gang/antigravity-plugin/blob/main/docs/USER-GUIDE.md)
