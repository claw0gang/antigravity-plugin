import assert from "node:assert/strict";
import test from "node:test";
import { nativeToolProgress } from "../src/harness/tool-progress.ts";

test("native tool progress preserves step identity and exposes only display metadata", () => {
  const active = new Map<number, string>();
  const step = { conversation_id: "private-id", step_index: 2, step_type: "tool", state: "ACTIVE" as const };
  const first = nativeToolProgress("run", { ...step, tool_name: "edit" }, active);
  assert.deepEqual(first, { stream: "tool", data: { phase: "start", name: "edit", toolCallId: "run:agy:2" } });
  assert.equal(nativeToolProgress("run", step, active).data.phase, "update");
  const terminal = nativeToolProgress("run", { ...step, state: "ERROR", tool_info: {
    name: "edit", parameters: { private: true }, error: { message: "sensitive" },
  } }, active);
  assert.deepEqual(terminal.data, { phase: "result", name: "edit", toolCallId: "run:agy:2", isError: true });
  assert.equal(active.size, 0);
  assert.equal(nativeToolProgress("run", { ...step, state: "DONE", tool_name: "private/path" }, active).data.name, "native_tool");
});
