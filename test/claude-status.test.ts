import { readClaudeStatus, renderClaudeStatus } from "../src/claude-status.js";
import type { ClaudyConfig } from "../src/config.js";

describe("Claude status", () => {
  const config: ClaudyConfig = {
    telegramBotToken: "token",
    telegramApiRoot: "https://api.telegram.org",
    telegramLocalMode: false,
    telegramAllowedUserIds: [123],
    telegramAllowedUserIdSet: new Set([123]),
    workspace: "/workspace",
    approvedDirectories: ["/workspace"],
    maxFileSize: 20 * 1024 * 1024,
    claudeSandboxMode: "danger-full-access",
    claudeApprovalPolicy: "never",
    maxParallelClaudeTasks: 2,
    automationTimezone: "Europe/Moscow",
  };

  it("reads Claude plan limits and renders the current state", async () => {
    const readSnapshot = vi.fn(async () => ({
      planType: "Claude Pro",
      usage: {
        session: {
          total_cost_usd: 0,
          total_api_duration_ms: 0,
          total_duration_ms: 0,
          total_lines_added: 0,
          total_lines_removed: 0,
          model_usage: {},
        },
        subscription_type: "pro",
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 2, resets_at: "2026-12-05T19:19:59+00:00" },
          seven_day: { utilization: 72, resets_at: "2026-12-09T10:59:59+00:00" },
          model_scoped: [
            { display_name: "Fable", utilization: 10, resets_at: "2026-12-09T11:00:00+00:00" },
            { display_name: "Unused", utilization: 0, resets_at: null },
          ],
        },
        behaviors: null,
      },
    }));

    const status = await readClaudeStatus(
      config,
      { threadId: "4eed6077-caa6-416f-a5d4-3408f221e1ca", workspace: "/workspace" },
      {
        model: "claude-opus-5-5",
        reasoningEffort: "high",
        tokenUsage: {
          total: usage(80_000),
          last: usage(25_000),
          modelContextWindow: 100_000,
        },
      },
      readSnapshot as never,
    );
    const rendered = renderClaudeStatus(status);

    expect(readSnapshot).toHaveBeenCalledWith("/workspace");
    expect(rendered.html).toContain("Статус Claude");
    expect(rendered.html).toContain("claude-opus-5-5 · high");
    expect(rendered.html).toContain("полный доступ");
    expect(rendered.html).toContain("75% свободно · 25 тыс. / 100 тыс.");
    expect(rendered.html).toContain("Claude · 5 ч.:</b> 98% осталось");
    expect(rendered.html).toContain("Claude · неделя:</b> 28% осталось");
    expect(rendered.html).toContain("Fable · неделя:</b> 90% осталось");
    expect(rendered.html).not.toContain("Unused");
    expect(rendered.html).toContain("Claude Pro");
    expect(rendered.html).toContain("Автоматизации:</b> по умолчанию Claude Code · Europe/Moscow");
  });

  it("shows durable automation scheduler health", () => {
    const rendered = renderClaudeStatus({
      model: "claude-opus-5-5",
      threadId: null,
      workspace: "/workspace",
      sandboxMode: "danger-full-access",
      approvalPolicy: "never",
      automationModel: "claude-opus-5-5",
      automationTimezone: "Europe/Moscow",
      rateLimits: [],
      automationHealth: {
        lastSuccessfulTickAt: new Date().toISOString(),
        scheduledCount: 2,
        dueCount: 1,
        runningCount: 1,
        activeWorkers: 1,
        queuedClaims: 0,
        healthy: true,
        status: "healthy",
      },
    });

    expect(rendered.plain).toContain("Планировщик");
    expect(rendered.plain).toContain("работает · тик 0с назад");
    expect(rendered.plain).toContain("Запущено: 1 · ожидает: 1");
  });

  it("keeps session status useful when account limits are unavailable", async () => {
    const status = await readClaudeStatus(
      config,
      { threadId: null, workspace: "/workspace" },
      {},
      vi.fn().mockRejectedValue(new Error("offline")),
    );

    const rendered = renderClaudeStatus(status);
    expect(rendered.plain).toContain("по умолчанию Claude Code");
    expect(rendered.plain).toContain("Данные о лимитах недоступны.");
  });

  it("shows a separately pinned automation model", async () => {
    const status = await readClaudeStatus(
      { ...config, claudeModel: "opus", automationModel: "haiku" },
      { threadId: null, workspace: "/workspace" },
      {},
      vi.fn().mockResolvedValue({ usage: null }),
    );

    expect(renderClaudeStatus(status).plain).toContain(
      "Автоматизации: haiku · Europe/Moscow",
    );
  });
});

function usage(totalTokens: number) {
  return {
    totalTokens,
    inputTokens: totalTokens,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
  };
}
