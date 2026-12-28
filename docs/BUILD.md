# Build from source

Use npm and a Node version supported by the locked OpenClaw 2026.12.2 SDK (24.x from 24.16.0 or ≥26.1.0). From a clean source checkout, run the following commands.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node tools/verify-artifact.mjs
npm run pack:check
npm pack
```

The build replaces `dist/` and records input and output hashes. Prepack verifies the existing build. Rebuild after editing any tracked build input, including tests, documentation and metadata. Verify the manifest against the frozen source even if the JavaScript matches a previous build. Inspect the archive before distribution.

For a source-only copy use `npm run export:public -- --output /absolute/path/to/new-directory`. Use a new directory outside the checkout with an existing parent. The export contains the files listed in `public-export.json` and a generated checksum manifest. Never publish a development checkout wholesale.

See [qualification](QUALIFICATION.md) for test scope.
