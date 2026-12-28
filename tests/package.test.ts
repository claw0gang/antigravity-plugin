import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const skill = readFileSync(new URL("../skills/antigravity-plugin/SKILL.md", import.meta.url), "utf8");
const guide = readFileSync(new URL("../docs/USER-GUIDE.md", import.meta.url), "utf8");
const publicExport = JSON.parse(
  readFileSync(new URL("../public-export.json", import.meta.url), "utf8"),
) as { files?: string[] };

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as {
  version?: string;
  main?: string;
  types?: string;
  files?: string[];
  scripts?: Record<string, string>;
  openclaw?: {
    extensions?: string[];
    runtimeExtensions?: string[];
    compat?: { pluginApi?: string; minGatewayVersion?: string };
    build?: { openclawVersion?: string; pluginSdkVersion?: string };
  };
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

test("minimum OpenClaw runtime range stays distinct from exact SDK build provenance", () => {
  assert.equal(pkg.version, "0.3.6");
  const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, pkg.version);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  assert.equal(pkg.openclaw?.compat?.pluginApi, ">=2026.9.2");
  assert.equal(pkg.openclaw?.compat?.minGatewayVersion, ">=2026.9.2");
  assert.equal(pkg.openclaw?.build?.openclawVersion, "2026.12.2");
  assert.equal(pkg.openclaw?.build?.pluginSdkVersion, "2026.12.2");
  assert.equal(pkg.peerDependencies?.openclaw, ">=2026.9.2");
  assert.equal(pkg.devDependencies?.openclaw, "2026.12.2");
  assert.notEqual(pkg.openclaw?.compat?.pluginApi, pkg.openclaw?.build?.pluginSdkVersion);
});

test("package ships built runtime and lightweight provider discovery before packing", () => {
  assert.equal(pkg.main, "./dist/index.js");
  assert.equal(pkg.types, "./dist/index.d.ts");
  assert.deepEqual(pkg.openclaw?.extensions, ["./dist/index.js"]);
  assert.deepEqual(pkg.openclaw?.runtimeExtensions, ["./dist/index.js"]);
  assert.ok(pkg.files?.includes("assets/icon.png"));
  assert.ok(publicExport.files?.includes("assets/icon.png"));
  assert.ok(pkg.files?.includes("dist"));
  assert.ok(pkg.files?.includes("skills"));
  assert.ok(pkg.files?.includes("openclaw.plugin.json"));
  assert.ok(pkg.files?.includes("README.md"));
  assert.ok(pkg.files?.includes("docs/USER-GUIDE.md"));
  assert.ok(pkg.files?.includes("docs/BUILD.md"));
  assert.ok(pkg.files?.includes("docs/QUALIFICATION.md"));
  assert.ok(!pkg.files?.includes("docs"));
  assert.ok(!pkg.files?.includes("tools"));
  assert.equal(pkg.scripts?.prepack, "node tools/verify-artifact.mjs --quiet");
  assert.ok(existsSync(new URL("../dist/provider-discovery.js", import.meta.url)));
});

test("ClawHub install and replacement preserve plugin access policy", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const commands = readme.split("\n").filter((line) => line.startsWith("openclaw plugins install "));
  assert.equal(commands.length, 2);
  for (const command of commands) {
    assert.ok(command.includes(`clawhub:@claw0gang/antigravity@${pkg.version} `));
    assert.ok(command.split(" ").includes("--no-enable"));
  }
  assert.equal(commands.filter((command) => command.split(" ").includes("--force")).length, 1);
});

test("bundled skill teaches concise Antigravity subagent usage", () => {
  assert.match(skill, /^user-invocable: false$/m);
  assert.match(skill, /sessions_spawn/);
  assert.match(skill, /sessions_yield/);
  assert.match(skill, /sessions_send/);
  assert.match(skill, /cleanup: "keep"/);
  assert.match(skill, /subagent/i);
  assert.match(skill, /antigravity\/\*/);
  assert.match(skill, /antigravity-cli\/\*/);
  assert.match(skill, /absolute paths/i);
  assert.match(skill, /workspace \/ AGY project scope/i);
  assert.match(skill, /configuration is persistent/i);
  assert.match(skill, /https:\/\/github\.com\/claw0gang\/antigravity-plugin/);
  assert.doesNotMatch(skill, /openclaw plugins install/);
  assert.ok(skill.length < 2000, "bundled skill must remain concise");
});

test("user guide covers the complete supported configuration and core usage", () => {
  for (const key of [
    "command", "printTimeout", "sandbox", "dangerouslySkipPermissions", "mode",
    "agent", "project", "newProject", "addDirs", "logFile",
  ]) {
    assert.match(guide, new RegExp(key), `missing config key: ${key}`);
  }
  assert.match(guide, /accept-edits/);
  assert.match(guide, /plan/);
  assert.match(guide, /sessions_spawn/);
  assert.match(guide, /absolute paths/i);
  assert.match(guide, /incoming images .*unsupported/i);
  assert.match(guide, /rejects operator-selected native agent names/);
  assert.match(guide, /antigravity-cli\/\*/);
  assert.ok(publicExport.files?.includes("docs/USER-GUIDE.md"));
  assert.ok(guide.length < 18000, "user guide must remain comprehensive but concise");
});
