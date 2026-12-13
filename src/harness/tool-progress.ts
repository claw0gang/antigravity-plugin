import type { AgentHarnessAttemptParamsV2 } from "../host/types.js";
import type { AgyStepUpdate } from "../protocol/agy-stream.js";

/** The validated native stream permits repeated ACTIVE events and one terminal per step. */
export function nativeToolProgress(
  runId: string, step: AgyStepUpdate, activeSteps: Map<number, string>,
): Parameters<NonNullable<AgentHarnessAttemptParamsV2["onAgentEvent"]>>[0] {
  const previous = activeSteps.get(step.step_index);
  const nativeName = step.tool_name ?? step.tool_info?.name ?? previous;
  const name = nativeName && /^[a-zA-Z0-9_.-]{1,128}$/u.test(nativeName) ? nativeName : "native_tool";
  const phase = step.state === "ACTIVE" ? (previous === undefined ? "start" : "update") : "result";
  if (phase === "result") activeSteps.delete(step.step_index);
  else activeSteps.set(step.step_index, name);
  return {
    stream: "tool",
    data: {
      phase, name, toolCallId: `${runId}:agy:${step.step_index}`,
      ...(phase === "result" ? { isError: step.state === "ERROR" || !!step.tool_info?.error } : {}),
    },
  };
}
