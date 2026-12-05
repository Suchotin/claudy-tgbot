import { InlineKeyboard, type Bot, type Context } from "grammy";

import type { AutomationScheduler } from "./automation-scheduler.js";
import {
  EFFORT_LEVELS,
  effortDescription,
  effortLabel,
  type ClaudeModelOption,
  type ClaudePreferences,
} from "./claude-preferences.js";
import { renderClaudeStatus } from "./claude-status.js";
import { contextKeyFromCtx } from "./context-key.js";
import { escapeHTML } from "./format.js";
import type { SessionRegistry } from "./session-registry.js";

type ShowTextScreen = (
  ctx: Context,
  html: string,
  plain: string,
  keyboard: InlineKeyboard,
) => Promise<void>;

export function registerClaudeSettingsUi(options: {
  bot: Bot<Context>;
  registry: SessionRegistry;
  automationScheduler?: AutomationScheduler;
  showTextScreen: ShowTextScreen;
}): void {
  const { bot, registry, automationScheduler, showTextScreen } = options;

  const load = async (ctx: Context): Promise<{
    contextKey: NonNullable<ReturnType<typeof contextKeyFromCtx>>;
    preferences: ClaudePreferences;
    models: ClaudeModelOption[];
  } | null> => {
    const contextKey = contextKeyFromCtx(ctx);
    if (!contextKey) return null;
    const [models, preferences] = await Promise.all([
      registry.listModels().catch(() => []),
      Promise.resolve(registry.getPreferences(contextKey)),
    ]);
    return { contextKey, preferences, models };
  };

  const showRoot = async (ctx: Context): Promise<void> => {
    const state = await load(ctx);
    if (!state) return;
    const selected = selectedModel(state.models, state.preferences);
    const auth = await registry.auth.read().catch(() => null);
    const lines = [
      "<b>Настройки</b>",
      "",
      `Модель: ${escapeHTML(selected?.displayName ?? state.preferences.model ?? "по умолчанию")}`,
      `Рассуждения: ${escapeHTML(effortLabel(state.preferences.reasoningEffort))}`,
      `Сначала план: ${state.preferences.planMode ? "включено" : "выключено"}`,
      `Доступ: ${accessLabel(state.preferences)}`,
      `Аккаунт: ${accountLabel(auth)}`,
    ];
    const keyboard = new InlineKeyboard()
      .text({ text: "Модель", style: "primary" }, "settings:model")
      .text({ text: "Рассуждения", style: "primary" }, "settings:effort")
      .row()
      .text(
        state.preferences.planMode
          ? { text: "📝 Сначала план · вкл", style: "success" }
          : "📝 Сначала план · выкл",
        "settings:plan:toggle",
      )
      .row()
      .text({ text: "Доступ", style: "primary" }, "settings:access")
      .text({ text: "Статус", style: "primary" }, "settings:status")
      .row()
      .text("Аккаунт", "settings:account")
      .row()
      .text("Назад", "menu:home");
    await showTextScreen(ctx, lines.join("\n"), stripHtml(lines.join("\n")), keyboard);
  };

  bot.callbackQuery("menu:settings", async (ctx) => {
    await ctx.answerCallbackQuery();
    await showRoot(ctx);
  });

  bot.callbackQuery("settings:status", async (ctx) => {
    const contextKey = contextKeyFromCtx(ctx);
    if (!contextKey) return;
    await ctx.answerCallbackQuery();
    const status = await registry.readStatus(contextKey);
    if (automationScheduler) status.automationHealth = automationScheduler.getHealth();
    const rendered = renderClaudeStatus(status);
    const keyboard = new InlineKeyboard().text("Назад", "menu:settings");
    await showTextScreen(ctx, rendered.html, rendered.plain, keyboard);
  });

  bot.callbackQuery("settings:model", async (ctx) => {
    const state = await load(ctx);
    if (!state) return;
    await ctx.answerCallbackQuery();
    const keyboard = new InlineKeyboard();
    for (const model of state.models) {
      const active = model.model === state.preferences.model
        || (!state.preferences.model && model.isDefault);
      keyboard.text(
        active
          ? { text: `${model.displayName} · выбрана`, style: "primary" }
          : model.displayName,
        `settings:model:set:${model.model}`,
      ).row();
    }
    keyboard.text("Назад", "menu:settings");
    await showTextScreen(
      ctx,
      "<b>Модель</b>\n\nВыбери модель для следующих задач в этом Telegram-диалоге",
      "Модель\n\nВыбери модель для следующих задач в этом Telegram-диалоге",
      keyboard,
    );
  });

  bot.callbackQuery(/^settings:model:set:(.+)$/, async (ctx) => {
    const state = await load(ctx);
    const model = state?.models.find((candidate) => candidate.model === ctx.match?.[1]);
    if (!state || !model) {
      await ctx.answerCallbackQuery({ text: "Модель больше недоступна" }).catch(() => {});
      return;
    }
    await registry.setPreferences(state.contextKey, { model: model.model });
    await ctx.answerCallbackQuery({ text: `Выбрана ${model.displayName}` });
    await showRoot(ctx);
  });

  bot.callbackQuery("settings:effort", async (ctx) => {
    const state = await load(ctx);
    if (!state) return;
    await ctx.answerCallbackQuery();
    const view = renderEffortScreen(state.models, state.preferences);
    await showTextScreen(ctx, view.html, stripHtml(view.html), view.keyboard);
  });

  bot.callbackQuery(/^settings:effort:set:([a-z]+)$/, async (ctx) => {
    const state = await load(ctx);
    const effort = ctx.match?.[1];
    const model = state ? selectedModel(state.models, state.preferences) : undefined;
    const supported = effortOptions(model);
    if (!state || !effort || (effort !== "default" && !supported.includes(effort))) {
      await ctx.answerCallbackQuery({ text: "Этот уровень недоступен" }).catch(() => {});
      return;
    }
    await registry.setPreferences(state.contextKey, { reasoningEffort: effort === "default" ? "" : effort });
    await ctx.answerCallbackQuery({ text: `Рассуждения: ${effortLabel(effort === "default" ? undefined : effort)}` });
    await showRoot(ctx);
  });

  bot.callbackQuery("settings:plan:toggle", async (ctx) => {
    const state = await load(ctx);
    if (!state) return;
    const planMode = !state.preferences.planMode;
    await registry.setPreferences(state.contextKey, { planMode });
    await ctx.answerCallbackQuery({
      text: planMode ? "Сначала план: Claude пришлёт план на подтверждение" : "Сначала план: выключено",
    });
    await showRoot(ctx);
  });

  bot.callbackQuery("settings:access", async (ctx) => {
    const state = await load(ctx);
    if (!state) return;
    await ctx.answerCallbackQuery();
    const current = accessKey(state.preferences);
    const keyboard = new InlineKeyboard();
    for (const item of [
      { key: "readonly", label: "Только чтение" },
      { key: "auto", label: "Автоматически" },
      { key: "full", label: "Полный доступ" },
    ] as const) {
      keyboard.text(
        item.key === current
          ? { text: `${item.label} · выбран`, style: "primary" }
          : item.key === "full"
            ? { text: item.label, style: "danger" }
            : item.label,
        `settings:access:set:${item.key}`,
      ).row();
    }
    keyboard.text("Назад", "menu:settings");
    await showTextScreen(
      ctx,
      "<b>Доступ</b>\n\nОпределяет, что Клоди может делать на сервере без отдельного разрешения",
      "Доступ\n\nОпределяет, что Клоди может делать на сервере без отдельного разрешения",
      keyboard,
    );
  });

  bot.callbackQuery(/^settings:access:set:(readonly|auto|full)$/, async (ctx) => {
    const state = await load(ctx);
    if (!state) return;
    const key = ctx.match?.[1];
    const patch: Partial<ClaudePreferences> = key === "readonly"
      ? { sandboxMode: "read-only", approvalPolicy: "never" }
      : key === "full"
        ? { sandboxMode: "danger-full-access", approvalPolicy: "never" }
        : { sandboxMode: "workspace-write", approvalPolicy: "on-request" };
    await registry.setPreferences(state.contextKey, patch);
    await ctx.answerCallbackQuery({ text: `Доступ: ${accessLabel({ ...state.preferences, ...patch })}` });
    await showRoot(ctx);
  });
}

function accountLabel(state: Awaited<ReturnType<SessionRegistry["auth"]["read"]>> | null): string {
  if (!state) return "не удалось проверить";
  if (!state.ready) return "не подключён";
  if (state.managedByApiKey || state.account?.type === "apiKey") return "OpenAI API";
  if (state.account?.planType) {
    const plan = state.account.planType;
    return `ChatGPT ${plan.charAt(0).toUpperCase()}${plan.slice(1)}`;
  }
  return state.account ? "ChatGPT" : "готов";
}

/** Effort screen: every level the selected model supports, plus Claude Code's default. */
export function renderEffortScreen(
  models: ClaudeModelOption[],
  preferences: ClaudePreferences,
): { html: string; keyboard: InlineKeyboard } {
  const model = selectedModel(models, preferences);
  const current = preferences.reasoningEffort || "default";
  const keyboard = new InlineKeyboard();
  for (const level of ["default", ...effortOptions(model)]) {
    const label = level === "default" ? "По умолчанию" : effortLabel(level);
    keyboard.text(
      level === current ? { text: `${label} · выбрано`, style: "primary" } : label,
      `settings:effort:set:${level}`,
    ).row();
  }
  keyboard.text("Назад", "menu:settings");
  const descriptions = effortOptions(model)
    .map((level) => `<b>${escapeHTML(effortLabel(level))}</b> — ${escapeHTML(effortDescription(level))}`);
  const html = [
    "<b>Рассуждения</b>",
    "",
    "Насколько глубоко Claude думает перед ответом и между шагами. Выше — внимательнее, но дольше и дороже по лимиту.",
    "",
    ...descriptions,
    "",
    "Быстро сменить: <code>/effort high</code>",
  ].join("\n");
  return { html, keyboard };
}

export function effortOptions(model: ClaudeModelOption | undefined): string[] {
  const supported = model?.supportedReasoningEfforts.map((item) => item.reasoningEffort) ?? [];
  return supported.length > 0 ? supported : [...EFFORT_LEVELS];
}

function selectedModel(models: ClaudeModelOption[], preferences: ClaudePreferences): ClaudeModelOption | undefined {
  return models.find((model) => model.model === preferences.model)
    ?? models.find((model) => model.isDefault)
    ?? models[0];
}

function accessKey(preferences: ClaudePreferences): "readonly" | "auto" | "full" {
  if (preferences.sandboxMode === "read-only") return "readonly";
  if (preferences.sandboxMode === "danger-full-access") return "full";
  return "auto";
}

function accessLabel(preferences: ClaudePreferences): string {
  const key = accessKey(preferences);
  return key === "readonly" ? "только чтение" : key === "full" ? "полный" : "автоматически";
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]+>/g, "");
}
