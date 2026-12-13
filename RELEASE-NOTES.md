# Antigravity 0.3.5

- Start or continue AGY text conversations in Control UI. Ordinary OpenClaw subagents can return files and continue in the same child session.
- Check readiness with `openclaw antigravity doctor`. View quota with `openclaw antigravity usage` or send `/agyusage` in a private admin chat.
- When upgrading from 0.3.4, check the [agent-specific runtime mapping](README.md#3-route-your-agent-to-agy). A visible model can still fail to start if the agent has no runtime selected.

Production checks covered Hydrogen Low and Medium at native effort on OpenClaw 2026.12.6 with AGY 1.5.30, including authenticated file downloads. The model list can briefly be empty. See the [user guide](docs/USER-GUIDE.md) for requirements and policy limits.
