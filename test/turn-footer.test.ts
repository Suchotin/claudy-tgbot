import { buildTurnFooter, cachedClaudeUsage, mergeKeyboards, prettyModel, resetUsageCache } from "../src/turn-footer.js";
import { InlineKeyboard } from "grammy";

const usage = (fiveHour: number, week: number) => ({
  session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 0, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
  subscription_type: "pro",
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: fiveHour, resets_at: "2026-12-05T18:20:00Z" },
    seven_day: { utilization: week, resets_at: "2026-12-09T10:00:00Z" },
  },
  behaviors: null,
}) as never;

const status = (used: number) => ({
  model: "claude-opus-5-5",
  reasoningEffort: "high",
  tokenUsage: {
    total: { totalTokens: used, inputTokens: used, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
    last: { totalTokens: used, inputTokens: used, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
    modelContextWindow: 1_000_000,
  },
});

describe("answer footer", () => {
  it("shows model, reasoning, context, limits and changed files", () => {
    const footer = buildTurnFooter({
      status: status(230_000),
      usage: usage(12, 31),
      changedFiles: ["/w/src/a_b.ts", "/w/README.md"],
      rewindCallback: "rw:0123456789",
    });

    expect(footer.text).toBe([
      "🧠 Opus 5.5 · высокие · контекст 23%",
      "⏳ лимит: 5 ч 12% · неделя 31%",
      "✏️ изменено файлов: 2 — `a_b.ts`, `README.md`",
    ].join("\n"));
    expect(footer.keyboard?.inline_keyboard.flat()).toEqual([
      expect.objectContaining({ text: "↩️ Откатить изменения", callback_data: "rw:0123456789" }),
    ]);
  });

  it("warns about a full context and spent limits", () => {
    const footer = buildTurnFooter({ status: status(820_000), usage: usage(86, 40), changedFiles: [], timezone: "UTC" });

    expect(footer.text).toContain("⚠️ Лимит «5 ч» израсходован на 86%, сброс 05.12, 18:20");
    expect(footer.text).toContain("⚠️ Контекст заполнен на 82%");
    expect(footer.keyboard?.inline_keyboard.flat().map((button) => button.text)).toEqual(["🗜 Сжать контекст", "＋ Новый диалог"]);
  });

  it("names models briefly", () => {
    expect(prettyModel("claude-fable-5-2[1m]")).toBe("Fable 5.2");
    expect(prettyModel("claude-haiku-5-5")).toBe("Haiku 5.5");
    expect(prettyModel(undefined)).toBe("Claude");
  });

  it("caches plan limits for two minutes", async () => {
    resetUsageCache();
    const read = vi.fn().mockResolvedValue(usage(1, 2));
    await cachedClaudeUsage(read, 1_000);
    await cachedClaudeUsage(read, 60_000);
    await cachedClaudeUsage(read, 200_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("merges a managed-bot keyboard with footer buttons", () => {
    const merged = mergeKeyboards(new InlineKeyboard().text("A", "a"), undefined, new InlineKeyboard().text("B", "b"));
    expect(merged?.inline_keyboard.flat().map((button) => button.text)).toEqual(["A", "B"]);
    expect(mergeKeyboards(undefined)).toBeUndefined();
  });
});
