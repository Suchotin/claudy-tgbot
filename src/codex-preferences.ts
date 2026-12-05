import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";

import type { CodexApprovalPolicy, CodexSandboxMode, CodyConfig } from "./config.js";

export interface CodexPreferences {
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string | null;
  sandboxMode: CodexSandboxMode;
  approvalPolicy: CodexApprovalPolicy;
}

export interface CodexModelOption {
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

export const FAST_SERVICE_TIER = "fast";

const EFFORT_DESCRIPTIONS: Record<string, string> = {
  low: "Быстро и экономно",
  medium: "Баланс скорости и качества",
  high: "Внимательно",
  xhigh: "Очень внимательно",
  max: "Максимально глубоко",
};

/** Maps a Claude Code model entry onto the model option the settings UI shows. */
export function modelOptionFromClaude(info: ModelInfo): CodexModelOption {
  return {
    id: info.value,
    model: info.value,
    displayName: info.displayName.replace(/\s*\(recommended\)\s*$/iu, "").replace(/^Default$/u, "По умолчанию"),
    description: info.description,
    isDefault: info.value === "default",
    defaultReasoningEffort: "",
    supportedReasoningEfforts: (info.supportsEffort === false ? [] : info.supportedEffortLevels ?? [])
      .map((effort) => ({ reasoningEffort: effort, description: EFFORT_DESCRIPTIONS[effort] ?? effort })),
    defaultServiceTier: null,
    serviceTiers: info.supportsFastMode
      ? [{ id: FAST_SERVICE_TIER, name: "Fast", description: "Быстрый режим Claude" }]
      : [],
  };
}

export function findFastServiceTier(
  model: CodexModelOption,
): CodexModelOption["serviceTiers"][number] | undefined {
  return model.serviceTiers.find((tier) => (
    tier.id === FAST_SERVICE_TIER || tier.id === "priority" || tier.name.toLowerCase() === "fast"
  ));
}

export function defaultCodexPreferences(config: CodyConfig): CodexPreferences {
  return {
    ...(config.codexModel ? { model: config.codexModel } : {}),
    sandboxMode: config.codexSandboxMode,
    approvalPolicy: config.codexApprovalPolicy,
  };
}

export function normalizeCodexPreferences(
  value: Partial<CodexPreferences> | undefined,
  config: CodyConfig,
): CodexPreferences {
  const defaults = defaultCodexPreferences(config);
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
    ...(value?.serviceTier === null || typeof value?.serviceTier === "string"
      ? { serviceTier: value.serviceTier }
      : {}),
    sandboxMode,
    approvalPolicy,
  };
}

function isSandboxMode(value: unknown): value is CodexSandboxMode {
  return value === "read-only" || value === "workspace-write" || value === "danger-full-access";
}

function isApprovalPolicy(value: unknown): value is CodexApprovalPolicy {
  return value === "never" || value === "on-request" || value === "on-failure" || value === "untrusted";
}
