// Audited host controls and native effects. Other denies remain with the host's
// independent restrictive-policy flag. Non-core names also require its manifest
// identity check before they can enter the safe-deny projection.
const HOST_CONTROL_TOOLS = Object.freeze([
  "gateway", "agents_list", "openclaw", "session_status", "progress_card",
  "conversations_list", "sessions_list", "sessions_history", "sessions_search",
] as const);
const HOST_CONTROL_SET = new Set<string>(HOST_CONTROL_TOOLS);

export const ANTIGRAVITY_OPENCLAW_SAFE_DENY_TOOLS = Object.freeze([
  ...HOST_CONTROL_TOOLS,
  "message", "sessions_send", "conversations_send", "conversations_turn",
  "automations", "sessions_spawn", "subagents",
  "web_fetch", "image_generate", "view_image", "browser",
  // Paired-node and GUI transports are absent from the selected native tools.
  "nodes", "dir_fetch", "file_fetch", "dir_list", "file_write",
  "canvas", "computer", "mobile_ui",
  // Operator-owned Gateway services. AGY's local shell has no shared-terminal
  // attachment, Control UI, Gateway portal or plugin-management tool.
  "plugins", "screen", "terminal", "portal",
  // These host stores and extensions are unavailable with inherited
  // customizations and MCP disabled.
  "skill_workshop", "skill_library", "tts", "video_generate", "music_generate",
  "memory_store", "memory_recall", "memory_forget", "intent",
  "wiki_search", "wiki_get", "wiki_apply", "lobster",
] as const);

const SAFE_DENY_SET = new Set<string>(ANTIGRAVITY_OPENCLAW_SAFE_DENY_TOOLS);

/** Preserve the existing unrestricted/system-only carrier and its identity. */
export const ANTIGRAVITY_AGY_CARRIER_TOOLS = Object.freeze([
  "view_file",
  "write_to_file",
  "replace_file_content",
  "list_dir",
  "find_by_name",
  "grep_search",
  "search_web",
  "read_url_content",
  "run_command",
  "manage_task",
  "ask_question",
  "generate_image",
  "invoke_subagent",
  "define_subagent",
  "send_message",
  "manage_subagents",
  "schedule",
] as const);

// No inherited delegate may regain omitted tools. Workflow, swarm, browser,
// media-generation and MCP entry points are also absent from this positive list.
const SELECTABLE_TOOLS = Object.freeze([
  "read_file", "write_file", "edit_file", "run_command", "manage_task",
  "ask_question", "search_web", "read_url_content", "send_message", "schedule",
] as const);

export function normalizeQualifiedSafeDeniedTools(value: readonly string[] | undefined): string[] {
  if (!value?.length) return [];
  const normalized = value.map((name) => name.trim());
  if (normalized.some((name) => !name || !SAFE_DENY_SET.has(name))) {
    throw new Error("ANTIGRAVITY received an unqualified OpenClaw tool deny");
  }
  if (new Set(normalized).size !== normalized.length) {
    throw new Error("ANTIGRAVITY received duplicate OpenClaw tool denies");
  }
  return normalized.sort();
}

export function requiresAgyToolSelection(safeDeniedTools: readonly string[]): boolean {
  return safeDeniedTools.some((name) => !HOST_CONTROL_SET.has(name));
}

export function deriveAgyCarrierTools(safeDeniedTools: readonly string[]): readonly string[] {
  if (!requiresAgyToolSelection(safeDeniedTools)) return ANTIGRAVITY_AGY_CARRIER_TOOLS;
  const denied = new Set(safeDeniedTools);
  const omitted = new Set<string>();
  if (["message", "sessions_send", "conversations_send", "conversations_turn"].some((name) => denied.has(name))) {
    omitted.add("send_message");
  }
  if (denied.has("automations")) omitted.add("schedule");
  if (denied.has("web_fetch")) omitted.add("read_url_content");
  // AGY's file reader can supply images to the model. Text files remain
  // accessible through the independently permitted native shell.
  if (denied.has("view_image")) omitted.add("read_file");
  return SELECTABLE_TOOLS.filter((tool) => !omitted.has(tool));
}
