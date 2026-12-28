import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createInvocationScope } from "../src/cli/invocation-scope.ts";
import { preflightAgyCapabilities, inspectAgyHelp, parseAgyVersion } from "../src/cli/capability-preflight.ts";
import { parseAgyModelsOutput } from "../src/harness/model-catalog.ts";
import { AGY_EFFORT_FLAGS } from "../src/harness/effort-probe.ts";

const STREAM_PROBE = ["--input-format", "stream-json", "--output-format", "stream-json", "--help"];
const MODEL_PROBE = ["--model", "antigravity-capability-probe", "--help"];
const CONVERSATION_PROBE = ["--conversation", "00000000-0000-0000-0000-000000000000", "--help"];
const TIMEOUT_PROBE = ["--print-timeout", "1s", "--help"];

for (const target of ["1.1.28", "1.2.2"]) {
  test(`synthetic ${target} fixtures exercise source flags/discovery without claiming native qualification`, async () => {
    const fixture = new URL(`./fixtures/agy/${target}/`, import.meta.url);
    const [version, help, models] = await Promise.all(["version.txt", "help.txt", "models.json"].map((file) => readFile(new URL(file, fixture), "utf8")));
    const scope = createInvocationScope({ command: process.execPath, cwd: process.cwd(), env: {}, timeoutMs: 1000 });
    const seen: string[][] = [];
    const result = await preflightAgyCapabilities({ scope, requiredFlags: ["--sandbox", "--project"], execute: async (params) => {
      assert.equal(params.scope, scope);
      assert.ok(params.timeoutMs > 0 && params.timeoutMs <= 1000);
      assert.ok(!("stdin" in params));
      seen.push([...params.args]);
      return { exitCode: 0, stdout: params.args[0] === "--version" ? version! : help!, stderr: "" };
    }});
    assert.equal(result.version, target);
    assert.equal(result.semanticQualification, "not_executed");
    assert.deepEqual(seen, [["--version"], ["--help"]]);
    assert.ok(parseAgyModelsOutput(models!).length > 0);
  });
}

test("newer stable AGY versions remain eligible syntax while capability checks govern behavior", () => {
  for (const version of ["agy version 1.2.9", "2.0.0", "10.4.7"]) {
    const normalized = version.replace(/^agy version /u, "");
    assert.equal(parseAgyVersion(version), normalized);
  }
  for (const version of ["1.1.27", "1.2.2-beta", "not a version", "1.2.2\n1.2.3"]) {
    assert.throws(() => parseAgyVersion(version), /version|minimum supported/);
  }
});

test("missing critical flags or stream-json option fail without accepting prefix collisions", async () => {
  const help = await readFile(new URL("./fixtures/agy/1.2.2/help.txt", import.meta.url), "utf8");
  assert.throws(() => inspectAgyHelp(help.replace("--conversation", "--conversation-future")), /missing: --conversation/);
  assert.throws(() => inspectAgyHelp(help.replace("Input: text, stream-json", "Input: text")), /--input-format stream-json/);
  assert.throws(() => inspectAgyHelp(help, ["--unknown-required"]), /missing: --unknown-required/);
});

test("AGY 1.6.4 advertises effort and stream options on stderr without another probe", async () => {
  // Selected lines from the signed-out Linux x64 binary's --help (empty stdout).
  const stderr = `Usage of agy:
  --conversation                  Resume a previous conversation by ID
  --effort                        Reasoning effort for the current CLI session (none|low|medium|high|xhigh|max)
  --input-format                  Input format for print mode (text, stream-json). stream-json reads one NDJSON message per line from stdin and runs a turn for each; it requires --output-format stream-json (default text)
  --model                         Model for the current CLI session
  --output-format                 Output format for print mode (text, json, stream-json) (default text)
  -p                              Short alias for --print
  --print                         Run a single prompt non-interactively and print the response
  --print-timeout                 Optional time limit for print mode; 0 waits until the turn completes (default 0s)
  --project                       Project ID or project name for the current CLI session
  --settings                      Settings for this session only, never saved: a JSON object of settings.json keys, inline or as a file path`;
  const scope = createInvocationScope({ command: process.execPath, env: {} });
  const result = await preflightAgyCapabilities({
    scope, requiredFlags: ["--project", ...AGY_EFFORT_FLAGS], requireExistingConversation: true,
    execute: async ({ args }) => {
      if (args[0] === "--version") return { exitCode: 0, stdout: "1.6.4", stderr: "" };
      assert.deepEqual(args, ["--help"]);
      return { exitCode: 0, stdout: "", stderr };
    },
  });
  assert.ok(result.advertisedFlags.includes("--effort"));
  // A mention in the input description or a diagnostic is not an option.
  const missing = stderr.replace(/^  --output-format .*$/mu, "warning: --output-format stream-json unavailable");
  assert.throws(() => inspectAgyHelp(missing), /missing: --output-format/);
});

test("preflight parser-probes documented stream transport when root help omits print-mode stream flags", async () => {
  const fixture = new URL("./fixtures/agy/1.2.2/", import.meta.url);
  const version = await readFile(new URL("version.txt", fixture), "utf8");
  const fixtureHelp = await readFile(new URL("help.txt", fixture), "utf8");
  const help = fixtureHelp
    .split(/\r?\n/u)
    .filter((line) => !line.includes("--input-format") && !line.includes("--output-format"))
    .join("\n");
  const scope = createInvocationScope({ command: process.execPath, cwd: process.cwd(), env: {}, timeoutMs: 1000 });
  const seen: string[][] = [];
  const result = await preflightAgyCapabilities({ scope, execute: async (params) => {
    seen.push([...params.args]);
    if (params.args[0] === "--version") return { exitCode: 0, stdout: version, stderr: "" };
    if (params.args.length === 1 && params.args[0] === "--help") return { exitCode: 0, stdout: help, stderr: "" };
    assert.deepEqual(params.args, STREAM_PROBE);
    return { exitCode: 0, stdout: "", stderr: "" };
  }});
  assert.equal(result.version, "1.2.2");
  assert.ok(result.advertisedFlags.includes("--input-format"));
  assert.ok(result.advertisedFlags.includes("--output-format"));
  assert.deepEqual(seen, [["--version"], ["--help"], STREAM_PROBE]);
});

test("preflight parser-probes known print-mode flags omitted from root help", async () => {
  const fixture = new URL("./fixtures/agy/1.2.2/", import.meta.url);
  const version = await readFile(new URL("version.txt", fixture), "utf8");
  const fixtureHelp = await readFile(new URL("help.txt", fixture), "utf8");
  const help = fixtureHelp
    .split(/\r?\n/u)
    .filter((line) => !line.includes("--model") && !line.includes("--conversation") && !line.includes("--print-timeout"))
    .join("\n");
  const scope = createInvocationScope({ command: process.execPath, cwd: process.cwd(), env: {}, timeoutMs: 1000 });
  const seen: string[][] = [];
  const combined = [...MODEL_PROBE.slice(0, -1), ...CONVERSATION_PROBE.slice(0, -1), ...TIMEOUT_PROBE];
  const result = await preflightAgyCapabilities({ scope, execute: async (params) => {
    seen.push([...params.args]);
    if (params.args[0] === "--version") return { exitCode: 0, stdout: version, stderr: "" };
    if (params.args.length === 1 && params.args[0] === "--help") return { exitCode: 0, stdout: help, stderr: "" };
    assert.deepEqual(params.args, combined);
    return { exitCode: 0, stdout: "", stderr: "" };
  }});
  assert.equal(result.version, "1.2.2");
  assert.deepEqual(seen, [["--version"], ["--help"], combined]);
});

test("unchanged help cannot prove hidden flags if an unknown flag also succeeds", async () => {
  const scope = createInvocationScope({ command: process.execPath, env: {} });
  const help = await readFile(new URL("./fixtures/agy/1.2.2/help.txt", import.meta.url), "utf8");
  const stderr = help.replace(/^  --model .*$/mu, "");
  for (const controlExit of [0, 2]) {
    const check = preflightAgyCapabilities({ scope, execute: async ({ args }) => {
      if (args[0] === "--version") return { exitCode: 0, stdout: "1.2.2", stderr: "" };
      return { exitCode: args[0] === "--antigravity-unsupported-flag" ? controlExit : 0, stdout: "", stderr };
    } });
    if (controlExit === 0) await assert.rejects(check, /cannot confirm --model/);
    else assert.ok((await check).advertisedFlags.includes("--model"));
  }
});

test("failed hidden model parser probe blocks admission and withholds diagnostics", async () => {
  const fixture = new URL("./fixtures/agy/1.2.2/", import.meta.url);
  const version = await readFile(new URL("version.txt", fixture), "utf8");
  const fixtureHelp = await readFile(new URL("help.txt", fixture), "utf8");
  const help = fixtureHelp.split(/\r?\n/u).filter((line) => !line.includes("--model")).join("\n");
  const scope = createInvocationScope({ command: process.execPath, env: {} });
  let calls = 0;
  await assert.rejects(preflightAgyCapabilities({ scope, execute: async (params) => {
    calls += 1;
    if (params.args[0] === "--version") return { exitCode: 0, stdout: version, stderr: "" };
    if (params.args.length === 1 && params.args[0] === "--help") return { exitCode: 0, stdout: help, stderr: "" };
    assert.deepEqual(params.args, MODEL_PROBE);
    return { exitCode: 2, stdout: "secret=fixture", stderr: "credentials=fixture" };
  }}), (error: Error) => {
    assert.match(error.message, /--model parser probe failed/);
    assert.match(error.message, /diagnostics withheld/);
    assert.doesNotMatch(error.message, /secret=|credentials=/);
    return true;
  });
  assert.equal(calls, 3);
});

test("failed stream parser probe blocks admission and withholds native diagnostics", async () => {
  const fixture = new URL("./fixtures/agy/1.2.2/", import.meta.url);
  const version = await readFile(new URL("version.txt", fixture), "utf8");
  const fixtureHelp = await readFile(new URL("help.txt", fixture), "utf8");
  const help = fixtureHelp
    .split(/\r?\n/u)
    .filter((line) => !line.includes("--input-format") && !line.includes("--output-format"))
    .join("\n");
  const scope = createInvocationScope({ command: process.execPath, env: {} });
  let calls = 0;
  await assert.rejects(preflightAgyCapabilities({ scope, execute: async (params) => {
    calls += 1;
    if (params.args[0] === "--version") return { exitCode: 0, stdout: version, stderr: "" };
    if (params.args.length === 1 && params.args[0] === "--help") return { exitCode: 0, stdout: help, stderr: "" };
    assert.deepEqual(params.args, STREAM_PROBE);
    return { exitCode: 2, stdout: "secret=fixture", stderr: "credentials=fixture" };
  }}), (error: Error) => {
    assert.match(error.message, /stream-json parser probe failed/);
    assert.match(error.message, /diagnostics withheld/);
    assert.doesNotMatch(error.message, /secret=|credentials=/);
    return true;
  });
  assert.equal(calls, 3);
});

test("preflight shares pre-abort and retirement fence and suppresses untrusted diagnostics", async () => {
  const controller = new AbortController();
  const scope = createInvocationScope({ command: process.execPath, env: {}, signal: controller.signal });
  controller.abort();
  let calls = 0;
  await assert.rejects(preflightAgyCapabilities({ scope, execute: async () => { calls++; throw new Error("must not call"); } }), /before inference admission/);
  assert.equal(calls, 0);
  const active = createInvocationScope({ command: process.execPath, env: {} });
  await assert.rejects(preflightAgyCapabilities({ scope: active, execute: async () => ({ exitCode: 1, stdout: "secret=fixture", stderr: "credentials=fixture" }) }), (error: Error) => {
    assert.match(error.message, /diagnostics withheld/);
    assert.doesNotMatch(error.message, /secret=|credentials=/);
    return true;
  });
});

test("named-agent policy requires the released missing-agent rejection", async () => {
  const scope = createInvocationScope({ command: process.execPath, env: {} });
  const help = await readFile(new URL("./fixtures/agy/1.2.2/help.txt", import.meta.url), "utf8");
  for (const version of ["1.3.3", "1.3.4", "1.5.25"]) {
    const calls: string[][] = [];
    const check = preflightAgyCapabilities({
      scope, requiredFlags: ["--agent"],
      execute: async ({ args }) => {
        calls.push([...args]);
        return { exitCode: 0, stdout: args[0] === "--version" ? version : help, stderr: "" };
      },
    });
    if (version === "1.3.3") {
      await assert.rejects(check, /reject a missing named agent/u);
      assert.deepEqual(calls, [["--version"]]);
    } else {
      assert.equal((await check).version, version);
      assert.deepEqual(calls, [["--version"], ["--help"]]);
    }
  }
});

test("exact resume requires the headless unknown-conversation fix while fresh runs retain their floor", async () => {
  const scope = createInvocationScope({ command: process.execPath, env: {} });
  const help = await readFile(new URL("./fixtures/agy/1.2.2/help.txt", import.meta.url), "utf8");
  for (const [version, resume, allowed] of [
    ["1.1.28", false, true], ["1.5.19", false, true], ["1.5.19", true, false],
    ["1.5.20", true, true], ["1.5.25", true, true], ["2.0.0", true, true],
  ] as const) {
    const calls: string[][] = [];
    const check = preflightAgyCapabilities({
      scope, requireExistingConversation: resume,
      execute: async ({ args }) => {
        calls.push([...args]);
        return { exitCode: 0, stdout: args[0] === "--version" ? version : help, stderr: "" };
      },
    });
    if (allowed) {
      assert.equal((await check).version, version);
      assert.deepEqual(calls, [["--version"], ["--help"]]);
    } else {
      await assert.rejects(check, /1\.5\.20 or newer is required to resume/u);
      assert.deepEqual(calls, [["--version"]]);
    }
  }
});
