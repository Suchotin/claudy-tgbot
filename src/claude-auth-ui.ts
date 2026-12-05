import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { InlineKeyboard, type Bot, type Context } from "grammy";

import {
  type ClaudeAccount,
  type ClaudeAuthService,
  type ClaudeAuthState,
  type ClaudeLoginCompletion,
} from "./claude-auth.js";
import type { ClaudyConfig } from "./config.js";
import { escapeHTML } from "./format.js";
import { safeEditMessage, safeReply } from "./telegram-api.js";

type ShowTextScreen = (
  ctx: Context,
  html: string,
  plain: string,
  keyboard: InlineKeyboard,
) => Promise<void>;

interface PendingLoginMessage {
  loginId: string;
  chatId: number;
  messageId: number;
  startedAt: string;
}

export interface AccountView {
  html: string;
  plain: string;
  keyboard: InlineKeyboard;
}

export class ClaudeAuthUi {
  private readonly journalPath: string;
  private pending: PendingLoginMessage | null = null;
  private readonly unsubscribeLogin: () => void;

  constructor(private readonly options: {
    bot: Bot<Context>;
    config: ClaudyConfig;
    auth: ClaudeAuthService;
    showTextScreen: ShowTextScreen;
    isBusy: () => boolean;
  }) {
    this.journalPath = path.join(
      options.config.workspace,
      ".claudy-tgbot",
      "runtime",
      "auth-login.json",
    );
    this.unsubscribeLogin = options.auth.onLoginCompleted((completion) => {
      void this.handleLoginCompletion(completion);
    });
    this.registerCallbacks();
  }

  async isReady(): Promise<boolean> {
    return this.options.auth.isReady();
  }

  async showAccount(ctx: Context, mode: "reply" | "edit" = "edit"): Promise<void> {
    const isOwner = ctx.from?.id === this.options.config.telegramOwnerUserId;
    try {
      const state = await this.options.auth.read();
      const view = renderAccountView(state, isOwner);
      await this.show(ctx, view, mode);
    } catch (error) {
      await this.show(ctx, renderAccountError(error, isOwner), mode);
    }
  }

  async requireReady(ctx: Context): Promise<boolean> {
    try {
      if (await this.isReady()) return true;
    } catch {
      // The account screen below owns the retry UX.
    }
    if (ctx.chat?.type === "private") {
      await this.showAccount(ctx, ctx.callbackQuery?.message ? "edit" : "reply");
    } else {
      await safeReply(ctx, "Подключи Claude на сервере (claude auth login)", {
        fallbackText: "Подключи Claude на сервере (claude auth login)",
      });
    }
    return false;
  }

  async recover(): Promise<void> {
    const pending = await this.readJournal();
    if (!pending) return;
    await safeEditMessage(
      this.options.bot,
      pending.chatId,
      pending.messageId,
      "<b>Вход в Claude</b>\n\nВход прерван перезапуском. Попробуй ещё раз",
      {
        fallbackText: "Вход в Claude\n\nВход прерван перезапуском. Попробуй ещё раз",
        replyMarkup: new InlineKeyboard()
          .text({ text: "Проверить вход", style: "primary" }, "auth:login")
          .row()
          .text("Назад", "menu:settings"),
      },
    ).catch(() => {});
    await this.clearJournal();
  }

  dispose(): void {
    this.unsubscribeLogin();
  }

  private registerCallbacks(): void {
    const { bot } = this.options;

    bot.callbackQuery("settings:account", async (ctx) => {
      await ctx.answerCallbackQuery();
      await this.showAccount(ctx);
    });

    // Claude Code is logged in on the server itself (claude auth login);
    // the button only re-checks the shared login.
    bot.callbackQuery("auth:login", async (ctx) => {
      await ctx.answerCallbackQuery({ text: "Проверяю вход…" }).catch(() => {});
      await this.showAccount(ctx);
    });

    bot.callbackQuery("auth:cancel", async (ctx) => {
      if (!await this.requireOwnerPrivate(ctx)) return;
      await this.options.auth.cancelPendingLogin().catch(() => {});
      await this.clearJournal();
      await ctx.answerCallbackQuery({ text: "Вход отменён" }).catch(() => {});
      await this.showAccount(ctx);
    });

    bot.callbackQuery("auth:logout", async (ctx) => {
      if (!await this.requireOwnerPrivate(ctx)) return;
      await ctx.answerCallbackQuery();
      const view = renderLogoutConfirmation();
      await this.options.showTextScreen(ctx, view.html, view.plain, view.keyboard);
    });

    bot.callbackQuery("auth:logout:confirm", async (ctx) => {
      if (!await this.requireOwnerPrivate(ctx)) return;
      if (this.options.isBusy()) {
        await ctx.answerCallbackQuery({ text: "Сначала закончу текущую работу" }).catch(() => {});
        return;
      }
      await ctx.answerCallbackQuery({ text: "Отключаю Claude…" }).catch(() => {});
      try {
        await this.options.auth.logout();
        await this.showAccount(ctx);
      } catch (error) {
        await this.show(ctx, renderAccountError(error, true), "edit");
      }
    });
  }

  private async requireOwnerPrivate(ctx: Context): Promise<boolean> {
    if (ctx.from?.id !== this.options.config.telegramOwnerUserId) {
      await ctx.answerCallbackQuery({ text: "Аккаунтом управляет владелец Клоди" }).catch(() => {});
      return false;
    }
    if (ctx.chat?.type !== "private") {
      await ctx.answerCallbackQuery({ text: "Вход доступен только в личном чате" }).catch(() => {});
      return false;
    }
    return true;
  }

  private async handleLoginCompletion(completion: ClaudeLoginCompletion): Promise<void> {
    const pending = this.pending ?? await this.readJournal();
    if (!pending || (completion.loginId && completion.loginId !== pending.loginId)) return;
    this.pending = null;
    await this.clearJournal();

    if (completion.success) {
      try {
        const state = await this.options.auth.read();
        const view = renderAccountView(state, true);
        await safeEditMessage(this.options.bot, pending.chatId, pending.messageId, view.html, {
          fallbackText: view.plain,
          replyMarkup: view.keyboard,
        });
        return;
      } catch {
        // Fall through to a generic success message: the account is still stored by Claude Code.
      }
    }

    const view = completion.success
      ? renderLoginSuccess()
      : renderLoginError(completion.error ?? "Не удалось завершить вход");
    await safeEditMessage(this.options.bot, pending.chatId, pending.messageId, view.html, {
      fallbackText: view.plain,
      replyMarkup: view.keyboard,
    }).catch(() => {});
  }

  private async show(ctx: Context, view: AccountView, mode: "reply" | "edit"): Promise<void> {
    if (mode === "edit" && ctx.callbackQuery?.message) {
      await this.options.showTextScreen(ctx, view.html, view.plain, view.keyboard);
      return;
    }
    await safeReply(ctx, view.html, { fallbackText: view.plain, replyMarkup: view.keyboard });
  }

  private async writeJournal(pending: PendingLoginMessage): Promise<void> {
    const directory = path.dirname(this.journalPath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, `.auth-login.${randomUUID()}.tmp`);
    await writeFile(temporary, `${JSON.stringify(pending)}\n`, { mode: 0o600 });
    await rename(temporary, this.journalPath);
  }

  private async readJournal(): Promise<PendingLoginMessage | null> {
    try {
      const parsed = JSON.parse(await readFile(this.journalPath, "utf8")) as PendingLoginMessage;
      if (
        typeof parsed.loginId !== "string"
        || !Number.isSafeInteger(parsed.chatId)
        || !Number.isSafeInteger(parsed.messageId)
      ) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private async clearJournal(): Promise<void> {
    this.pending = null;
    await unlink(this.journalPath).catch(() => {});
  }
}

export function renderAccountView(state: ClaudeAuthState, isOwner: boolean): AccountView {
  if (!state.ready) {
    const description = isOwner
      ? "Claude Code на сервере не авторизован. Выполни на сервере команду claude auth login (или задай ANTHROPIC_API_KEY), затем нажми «Проверить»"
      : "Claude ещё не подключён. Это может сделать владелец Клоди";
    const keyboard = new InlineKeyboard();
    if (isOwner) {
      keyboard.text({ text: "Проверить", style: "primary" }, "settings:account").row();
    }
    keyboard.text("Назад", "menu:settings");
    return {
      html: `<b>Аккаунт Claude</b>\n\n${escapeHTML(description)}`,
      plain: `Аккаунт Claude\n\n${description}`,
      keyboard,
    };
  }

  const account = state.account;
  const details = account
    ? accountDetails(account, state.managedByApiKey)
    : ["Claude готов к работе"];
  const keyboard = new InlineKeyboard();
  keyboard.text("Назад", "menu:settings");
  return {
    html: ["<b>Аккаунт Claude</b>", "", ...details.map(escapeHTML)].join("\n"),
    plain: ["Аккаунт Claude", "", ...details].join("\n"),
    keyboard,
  };
}

export function renderDeviceLoginView(verificationUrl: string, userCode: string): AccountView {
  const html = [
    "<b>Вход в Claude</b>",
    "",
    "Открой страницу входа и введи код",
    `<code>${escapeHTML(userCode)}</code>`,
  ].join("\n");
  const plain = `Вход в Claude\n\nОткрой страницу входа и введи код\n${userCode}`;
  const keyboard = new InlineKeyboard()
    .url({ text: "Открыть страницу входа", style: "primary" }, verificationUrl)
    .row()
    .text("Отменить", "auth:cancel");
  return { html, plain, keyboard };
}

function renderLogoutConfirmation(): AccountView {
  const text = "Клоди не сможет выполнять задачи и автоматизации до следующего входа";
  return {
    html: `<b>Выйти из Claude?</b>\n\n${text}`,
    plain: `Выйти из Claude?\n\n${text}`,
    keyboard: new InlineKeyboard()
      .text({ text: "Выйти", style: "danger" }, "auth:logout:confirm")
      .row()
      .text("Назад", "settings:account"),
  };
}

function renderLoginSuccess(): AccountView {
  return {
    html: "<b>Готово</b>\n\nClaude подключён",
    plain: "Готово\n\nClaude подключён",
    keyboard: new InlineKeyboard().text("Настройки", "menu:settings"),
  };
}

function renderLoginError(error: unknown): AccountView {
  const message = error instanceof Error ? error.message : String(error);
  return {
    html: `<b>Не удалось войти в Claude</b>\n\n${escapeHTML(message)}`,
    plain: `Не удалось войти в Claude\n\n${message}`,
    keyboard: new InlineKeyboard()
      .text({ text: "Попробовать ещё раз", style: "primary" }, "auth:login")
      .row()
      .text("Назад", "settings:account"),
  };
}

function renderAccountError(error: unknown, isOwner: boolean): AccountView {
  const message = error instanceof Error ? error.message : String(error);
  const keyboard = new InlineKeyboard();
  if (isOwner) keyboard.text({ text: "Повторить", style: "primary" }, "settings:account").row();
  keyboard.text("Назад", "menu:settings");
  return {
    html: `<b>Аккаунт Claude</b>\n\nНе удалось проверить вход\n${escapeHTML(message)}`,
    plain: `Аккаунт Claude\n\nНе удалось проверить вход\n${message}`,
    keyboard,
  };
}

function accountDetails(account: ClaudeAccount, managedByApiKey: boolean): string[] {
  if (managedByApiKey || account.type === "apiKey") {
    return ["Anthropic API", "Авторизация управляется ключом ANTHROPIC_API_KEY на сервере"];
  }
  const plan = account.planType ? formatPlan(account.planType) : "Claude";
  return [plan, ...(account.email ? [account.email] : []), "Вход общий с Claude Code и VS Code на сервере"];
}

export function formatPlan(planType: string): string {
  const normalized = planType.trim().toLowerCase().replace(/^claude\s+/, "");
  const labels: Record<string, string> = {
    free: "Claude Free",
    pro: "Claude Pro",
    max: "Claude Max",
    team: "Claude Team",
    enterprise: "Claude Enterprise",
  };
  return labels[normalized] ?? `Claude ${planType.replace(/^claude\s+/i, "")}`;
}
