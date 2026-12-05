import type { ClaudyConfig } from "../src/config.js";
import {
  defaultClaudePreferences,
  effortLabel,
  modelOptionFromClaude,
  normalizeClaudePreferences,
} from "../src/claude-preferences.js";
import { renderEffortScreen } from "../src/claude-settings-ui.js";

const config: ClaudyConfig = {
  telegramBotToken: "bot-token",
  telegramApiRoot: "https://api.telegram.org",
  telegramLocalMode: false,
  telegramAllowedUserIds: [123],
  telegramAllowedUserIdSet: new Set([123]),
  workspace: "/workspace/base",
  approvedDirectories: ["/workspace"],
  maxFileSize: 20 * 1024 * 1024,
  claudeApiKey: "claude-key",
  claudeModel: "opus",
  claudeSandboxMode: "workspace-write",
  claudeApprovalPolicy: "on-request",
  maxParallelClaudeTasks: 2,
} as ClaudyConfig;

describe("Claude preferences", () => {
  it("starts from the configured model and access policy", () => {
    expect(defaultClaudePreferences(config)).toEqual({
      model: "opus",
      sandboxMode: "workspace-write",
      approvalPolicy: "on-request",
    });
  });

  it("keeps valid per-dialog overrides, plan mode, and drops the old fast tier", () => {
    expect(normalizeClaudePreferences({
      model: " sonnet ",
      reasoningEffort: " high ",
      planMode: true,
      serviceTier: "fast",
      sandboxMode: "invalid" as never,
      approvalPolicy: "invalid" as never,
    } as never, config)).toEqual({
      model: "sonnet",
      reasoningEffort: "high",
      planMode: true,
      sandboxMode: "workspace-write",
      approvalPolicy: "on-request",
    });
  });

  it("maps Claude Code models with their reasoning levels and no fast tier", () => {
    const option = modelOptionFromClaude({
      value: "default",
      displayName: "Default (recommended)",
      description: "Opus 5.5",
      supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
      supportsFastMode: true,
    });
    expect(option).toMatchObject({ model: "default", displayName: "По умолчанию", isDefault: true, serviceTiers: [] });
    expect(option.supportedReasoningEfforts.map((item) => item.reasoningEffort))
      .toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("offers every reasoning level plus the default on the effort screen", () => {
    const view = renderEffortScreen([], { reasoningEffort: "xhigh", sandboxMode: "workspace-write", approvalPolicy: "on-request" });
    const buttons = view.keyboard.inline_keyboard.flat();

    expect(buttons.map((button) => button.text)).toEqual([
      "По умолчанию",
      "Низкие",
      "Средние",
      "Высокие",
      "Очень высокие · выбрано",
      "Максимальные",
      "Назад",
    ]);
    expect(view.html).toContain("<b>Максимальные</b>");
    expect(effortLabel(undefined)).toBe("по умолчанию");
  });
});
