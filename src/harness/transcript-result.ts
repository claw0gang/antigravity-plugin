import {
  loadOpenClawTranscriptRuntime,
  prepareOpenClawAssistantTranscriptMessage,
  type OpenClawTranscriptRuntime,
} from "../host/transcript.js";
import type { AgentHarnessAttemptParamsV2, AgentMessage } from "../host/types.js";
import { assertFinalAuthority } from "./diagnostics.js";
import type { AntigravityAttemptResult } from "./result.js";

type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;

export type AntigravityTranscriptPersistence = Readonly<{
  owned: boolean;
  idempotencyKey?: string;
  completedAssistant?: AssistantMessage;
}>;

function assistantVisibleText(message: AssistantMessage): string {
  return message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
}

/**
 * Persist one successful native final answer through OpenClaw's admitted
 * transcript target as a durability mirror. Delivery remains owned by the
 * AgentHarness result path; transcript branch placement must not control or
 * suppress ordinary subagent completion/announcement.
 */
export async function persistAntigravityCompletedAssistant(params: {
  attempt: AgentHarnessAttemptParamsV2;
  result: AntigravityAttemptResult;
  runtime?: OpenClawTranscriptRuntime;
}): Promise<AntigravityTranscriptPersistence> {
  if (params.result.terminal.kind !== "ok" || params.result.antigravityOutcome.kind !== "completed" ||
      !params.result.assistantTexts.some((text) => text.trim())) return { owned: false };

  const admission = params.attempt.userTurnTranscriptRecorder?.getAdmissionReceipt();
  if (!admission) {
    // Synthetic, detached, or otherwise non-admitted attempts keep the existing
    // assistantTexts-only result path. Never invent transcript authority.
    return { owned: false };
  }

  assertFinalAuthority(() => params.attempt.hostCapabilities.assertActive());
  const idempotencyKey = `antigravity-assistant:${params.attempt.runId}`;
  const target = params.attempt.sessionTarget;
  // The receipt names the physical transcript database. sessionTarget.storePath can
  // name the logical session store, so never replace the receipt with that path.
  if (admission.role !== "user" || !admission.entryId?.trim() || !admission.storePath?.trim() ||
      admission.agentId !== (target?.agentId ?? params.attempt.agentId) ||
      admission.sessionKey !== (target?.sessionKey ?? params.attempt.sessionKey) ||
      admission.sessionId !== params.attempt.sessionId || admission.sessionId !== params.result.sessionIdUsed) {
    throw new Error("ANTIGRAVITY assistant transcript admission does not match the settled session target");
  }
  const sourceMessage = params.result.currentAttemptCompletedAssistant;
  if (!sourceMessage || sourceMessage.role !== "assistant") {
    throw new Error("ANTIGRAVITY completed assistant message is missing from the settled attempt");
  }
  const prepared = prepareOpenClawAssistantTranscriptMessage({
    message: structuredClone(sourceMessage),
    agentId: admission.agentId,
    sessionKey: admission.sessionKey,
    ...(params.attempt.prepareAssistantTranscriptMessage
      ? { prepareAssistantTranscriptMessage: params.attempt.prepareAssistantTranscriptMessage }
      : {}),
  });
  if (!prepared) {
    // A host transcript hook made the authoritative decision to suppress this row.
    return { owned: true };
  }
  if (prepared.role !== "assistant") {
    throw new Error("ANTIGRAVITY assistant transcript hook returned a non-assistant message");
  }
  if (!assistantVisibleText(prepared).trim() && !(prepared.openclawDelivery?.mediaUrls?.length)) {
    return { owned: true };
  }

  const runtime = params.runtime ?? (await loadOpenClawTranscriptRuntime());
  const message = { ...prepared, idempotencyKey } as AssistantMessage & { idempotencyKey: string };
  // Runtime loading and message preparation precede this final plugin check.
  // The strict SDK append independently owns the canonical commit boundary.
  await assertFinalAuthority(() => params.result.antigravityDeliveryGuard?.());
  assertFinalAuthority(() => params.attempt.hostCapabilities.assertActive());
  const append = await runtime.appendAssistant({
    agentId: admission.agentId,
    sessionId: admission.sessionId,
    sessionKey: admission.sessionKey,
    storePath: admission.storePath,
    config: params.attempt.config,
    idempotencyLookup: "scan",
    runId: params.attempt.runId,
    preparation: { source: params.attempt.hostCapabilities.assertActive },
    message,
    // Bind this native answer to the exact admitted user turn rather than the
    // mutable transcript leaf. Session replacement is separately rejected by
    // the strict identity-checked append.
    parentId: admission.entryId,
  });
  if (append.kind === "rejected") {
    throw new Error("ANTIGRAVITY completed assistant transcript target changed before persistence");
  }
  if (append.kind !== "result") {
    throw new Error("ANTIGRAVITY completed assistant transcript was unexpectedly suppressed");
  }
  if (append.result.message.role !== "assistant") {
    throw new Error("ANTIGRAVITY strict transcript append returned a non-assistant message");
  }
  const completedAssistant = append.result.message;

  if (append.result.appended) {
    try {
      // The strict append is the commit boundary. If attempt authority changes
      // while that awaited commit is in flight, the committed row remains
      // canonical and owned; only the optional notification is suppressed.
      params.attempt.hostCapabilities.assertActive();
      await runtime.publishUpdate({
        agentId: admission.agentId,
        sessionId: admission.sessionId,
        sessionKey: admission.sessionKey,
        storePath: admission.storePath,
      });
    } catch {
      // A post-commit authority change or notification failure cannot invalidate
      // the canonical assistant row or trigger duplicate native inference/tool work.
    }
  }
  return { owned: true, idempotencyKey, completedAssistant };
}
