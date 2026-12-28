# How the runtime works

OpenClaw admits requests, selects the agent runtime, owns the session transcript and delivers replies. The plugin registers the `antigravity` provider and harness. AGY owns authentication, project access, inference, conversations and native tools.

## Selection and execution

Model discovery reads AGY’s JSON inventory. Policy determines which models may be selected. The [agent mapping](../examples/openclaw.json5) determines which runtime handles a matching selection. Effort metadata comes from native probes. A selected model must match the native response.

The harness checks CLI capabilities, projects the admitted request and supported tool restrictions, and runs AGY in headless mode. A fresh turn supplies the configured project. The plugin rejects unsupported mandatory restrictions supplied to the harness. Host profiles and exec approval settings alone can still leave AGY’s native shell available. No host tool or MCP bridge is installed. The plugin does not supply a substitute model or a separate login service.

## Process and delivery boundaries

Each turn starts a separate CLI process with an explicit model, an argument array and no shell. The CLI receives the process environment and workspace. Where needed the plugin writes a temporary AGY agent definition for instructions and native tool selection. See [data handling](../NOTICE.md). The harness sends one user event on stdin and closes the stream. It checks stream events, native model acknowledgement and the terminal result before returning an answer. Progress previews are distinct from the final reply.

The earlier of the host deadline and `printTimeout` limits the attempt. Cancellation stops further input and initiates cleanup of the owned process group and streams. This is a POSIX process boundary. It cannot guarantee control over independently detached descendants. A timeout or broken stream after launch does not prove that tools had no effects.

## Session continuity

The harness associates the OpenClaw session with the native conversation. A continuation passes the stored conversation ID and checks the returned identity. Changes in ownership, model, scope or tool policy can invalidate the binding. The scope key cannot attest the signed-in account or project membership. A reset must drain active work before clearing it. The plugin does not automatically replay a turn that may have run.

OpenClaw owns ordinary child creation, completion and delivery to the parent. The harness returns the result through OpenClaw’s normal delivery path. For supported file links the authenticated client retrieves the attachment through the Gateway. See the [user guide](USER-GUIDE.md) for restrictions.
