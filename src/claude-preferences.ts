import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";

import type { ClaudeApprovalPolicy, ClaudeSandboxMode, ClaudyConfig } from "./config.js";

export interface ClaudePreferences {
  model?: string;
  reasoningEffort?: string;
  /** Claude explores read-only and sends a plan for approval before changing anything. */
  planMode?: boolean;
  sandboxMode: ClaudeSandboxMode;
  approvalPolicy: ClaudeApprovalPolicy;
}

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

const EFFORT_LABELS: Record<string, string> = {
  low: "Низкие",
  medium: "Средние",
  high: "Высокие",
  xhigh: "Очень высокие",
  max: "Максимальные",
};

const EFFORT_DESCRIPTIONS: Record<string, string> = {
  low: "быстрые ответы и простые правки, экономит лимит",
  medium: "баланс скорости и качества для обычной работы",
  high: "внимательно: код, отладка, анализ",
  xhigh: "очень внимательно: сложные задачи и долгая автономная работа",
  max: "максимально глубоко, для самых трудных задач; заметно дольше и дороже",
};

export function effortLabel(value: string | undefined | null): string {
  return value ? EFFORT_LABELS[value] ?? value : "по умолчанию";
}

export function effortDescription(value: string): string {
  return EFFORT_DESCRIPTIONS[value] ?? value;
}

export function isEffortLevel(value: unknown): value is (typeof EFFORT_LEVELS)[number] {
  return typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
}

export interface ClaudeModelOption {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: Array<{
    reasoningEffort: string;
    description: string;
  }>;
  defaultServiceTier: string | null;
  serviceTiers: Array<{
    id: string;
    name: string;
    description: string;
  }>;
}

/** Maps a Claude Code model entry onto the model option the settings UI shows. */
export function modelOptionFromClaude(info: ModelInfo): ClaudeModelOption {
  return {
    id: info.value,
    model: info.value,
    displayName: info.displayName.replace(/\s*\(recommended\)\s*$/iu, "").replace(/^Default$/u, "По умолчанию"),
    description: info.description,
    isDefault: info.value === "default",
    defaultReasoningEffort: "",
    supportedReasoningEfforts: (info.supportsEffort === false ? [] : info.supportedEffortLevels ?? [])
      .map((effort) => ({ reasoningEffort: effort, description: effortDescription(effort) })),
    defaultServiceTier: null,
    serviceTiers: [],
  };
}

export function defaultClaudePreferences(config: ClaudyConfig): ClaudePreferences {
  return {
    ...(config.claudeModel ? { model: config.claudeModel } : {}),
    sandboxMode: config.claudeSandboxMode,
    approvalPolicy: config.claudeApprovalPolicy,
  };
}

export function normalizeClaudePreferences(
  value: Partial<ClaudePreferences> | undefined,
  config: ClaudyConfig,
): ClaudePreferences {
  const defaults = defaultClaudePreferences(config);
  const sandboxMode = isSandboxMode(value?.sandboxMode)
    ? value.sandboxMode
    : defaults.sandboxMode;
  const approvalPolicy = isApprovalPolicy(value?.approvalPolicy)
    ? value.approvalPolicy
    : defaults.approvalPolicy;
  return {
    ...(typeof value?.model === "string" && value.model.trim()
      ? { model: value.model.trim() }
      : defaults.model ? { model: defaults.model } : {}),
    ...(typeof value?.reasoningEffort === "string" && value.reasoningEffort.trim()
      ? { reasoningEffort: value.reasoningEffort.trim() }
      : {}),
    ...(value?.planMode === true ? { planMode: true } : {}),
    sandboxMode,
    approvalPolicy,
  };
}

function isSandboxMode(value: unknown): value is ClaudeSandboxMode {
  return value === "read-only" || value === "workspace-write" || value === "danger-full-access";
}

function isApprovalPolicy(value: unknown): value is ClaudeApprovalPolicy {
  return value === "never" || value === "on-request" || value === "on-failure" || value === "untrusted";
}
