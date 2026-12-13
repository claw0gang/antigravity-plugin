# Verification scope

Qualification proves ANTIGRAVITY. It does not qualify, install, upgrade, downgrade, restart, reconfigure, patch, or otherwise manage OpenClaw.

Use a disposable checkout and isolated test profile. The production host is context only. Production compatibility is read-only. You must not use production OpenClaw as a version-matrix or upgrade test subject.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm test
npm run test:source
npm run test:build-tools
npm run pack:check
```

The SDK is locked for builds, but runtime host admission is not pinned to that exact release or calendar family. A newer stable OpenClaw release is not rejected merely because its version number moved forward. Check the public SDK contracts and the host’s own requirements.

Fixture tests do not establish real login, model availability, tooling or delivery. In an authorized isolated environment, check the [quick start](../README.md), exact same-session recall, ordinary child completion and continuation, a workspace file and its authenticated download. Verify policy refusals and quota separately. Real turns may consume quota. Keep credentials and transcripts out of reports.
