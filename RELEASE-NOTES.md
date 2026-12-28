# Antigravity 0.3.6

- Improves cancellation cleanup when OpenClaw acknowledges session changes late. Resuming still requires the original binding and compatible tool policy.
- Tightens AGY flag detection and deadline handling. Model discovery releases completed callers and stale configuration state.
- Explains how to troubleshoot tool deny lists and continue a retained OpenClaw child.

Upgrading from 0.3.5 requires no new login or configuration migration. Keep the agent runtime mapping. AGY can edit files and run commands as the Gateway user. Host exec approvals do not govern its shell.

With OpenClaw 2026.12.22 and AGY 1.6.4, this runtime passed direct and child qualification on Linux x64 and a targeted smoke test on Linux ARM64. Full ARM64 qualification remains open.
