import { randomUUID } from "node:crypto";
import path from "node:path";

import { InlineKeyboard, type Bot, type Context } from "grammy";

import type { RewindFilesResult } from "@anthropic-ai/claude-agent-sdk";

import { rewindTurnFiles } from "./claude-rewind.js";
import type { TurnChanges } from "./claude-session.js";
import { contextKeyFromCtx, type TelegramContextKey } from "./context-key.js";
import { friendlyErrorText } from "./error-messages.js";
import { escapeHTML } from "./format.js";
import type { SessionRegistry } from "./session-registry.js";
import { safeEditMessage, safeReply } from "./telegram-api.js";

interface RewindTarget extends TurnChanges {
  contextKey: TelegramContextKey;
  createdAt: number;
}

const MAX_TARGETS = 200;

/** Short ids for «↩️ Откатить» buttons (callback data is limited to 64 bytes). */
export class RewindTargets {
  private readonly targets = new Map<string, RewindTarget>();

  register(contextKey: TelegramContextKey, changes: TurnChanges): string {
    const id = randomUUID().replaceAll("-", "").slice(0, 10);
    this.targets.set(id, { ...changes, contextKey, createdAt: Date.now() });
    while (this.targets.size > MAX_TARGETS) {
      const oldest = this.targets.keys().next().value;
      if (oldest === undefined) break;
      this.targets.delete(oldest);
    }
    return id;
  }

  get(id: string): RewindTarget | undefined {
    return this.targets.get(id);
  }

  delete(id: string): void {
    this.targets.delete(id);
  }
}

export const rewindTargets = new RewindTargets();

export function rewindCallback(id: string): string {
  return `rw:${id}`;
}

export function registerRewindUi(options: {
  bot: Bot<Context>;
  registry: SessionRegistry;
  isBusy: (contextKey: TelegramContextKey) => boolean;
  targets?: RewindTargets;
  rewind?: typeof rewindTurnFiles;
}): void {
  const { bot, registry, isBusy } = options;
  const targets = options.targets ?? rewindTargets;
  const rewind = options.rewind ?? rewindTurnFiles;

  bot.callbackQuery(/^rw:([a-f0-9]{10})$/u, async (ctx) => {
    const target = resolveTarget(ctx, targets);
    if (!target) {
      await ctx.answerCallbackQuery({ text: "Откат уже недоступен" }).catch(() => {});
      return;
    }
    await ctx.answerCallbackQuery({ text: "Проверяю изменения…" }).catch(() => {});
    try {
      const preview = await rewind(target, { dryRun: true });
      if (!preview.canRewind || (preview.filesChanged?.length ?? 0) === 0) {
        await safeReply(ctx, escapeHTML(nothingToRewind(preview)), { fallbackText: nothingToRewind(preview) });
        return;
      }
      const html = renderRewindConfirmation(preview);
      await safeReply(ctx, html, {
        fallbackText: html.replace(/<[^>]+>/gu, ""),
        replyMarkup: new InlineKeyboard()
          .text({ text: "↩️ Да, откатить", style: "danger" }, `rw:${ctx.match?.[1]}:go`)
          .text("Отмена", `rw:${ctx.match?.[1]}:no`),
      });
    } catch (error) {
      await safeReply(ctx, `Не удалось проверить изменения: ${escapeHTML(friendlyErrorText(error))}`, {
        fallbackText: `Не удалось проверить изменения: ${friendlyErrorText(error)}`,
      });
    }
  });

  bot.callbackQuery(/^rw:([a-f0-9]{10}):(go|no)$/u, async (ctx) => {
    const chatId = ctx.chat?.id;
    const messageId = ctx.callbackQuery.message?.message_id;
    if (ctx.match?.[2] === "no") {
      await ctx.answerCallbackQuery({ text: "Откат отменён" }).catch(() => {});
      if (chatId && messageId) await bot.api.deleteMessage(chatId, messageId).catch(() => {});
      return;
    }
    const target = resolveTarget(ctx, targets);
    if (!target) {
      await ctx.answerCallbackQuery({ text: "Откат уже недоступен" }).catch(() => {});
      return;
    }
    if (isBusy(target.contextKey)) {
      await ctx.answerCallbackQuery({ text: "Сначала дождись окончания текущей задачи" }).catch(() => {});
      return;
    }
    await ctx.answerCallbackQuery({ text: "Откатываю…" }).catch(() => {});
    try {
      const result = await rewind(target);
      if (!result.canRewind) throw new Error(result.error || "Claude Code отказался откатывать файлы");
      targets.delete(ctx.match?.[1] ?? "");
      const files = result.filesChanged ?? target.changedFiles;
      await noteRewind(registry, target, files);
      const html = [
        "<b>↩️ Изменения откачены</b>",
        "",
        ...files.slice(0, 15).map((file) => `• <code>${escapeHTML(path.basename(file))}</code>`),
        ...(result.skippedLinks ? ["", `Пропущено файлов-ссылок: ${result.skippedLinks}`] : []),
        "",
        "Claude узнает об откате в следующем сообщении.",
      ].join("\n");
      if (chatId && messageId) {
        await safeEditMessage(bot, chatId, messageId, html, { fallbackText: html.replace(/<[^>]+>/gu, "") });
      }
    } catch (error) {
      await safeReply(ctx, `Не удалось откатить: ${escapeHTML(friendlyErrorText(error))}`, {
        fallbackText: `Не удалось откатить: ${friendlyErrorText(error)}`,
      });
    }
  });
}

export function renderRewindConfirmation(preview: RewindFilesResult): string {
  const files = preview.filesChanged ?? [];
  const stats = preview.insertions !== undefined || preview.deletions !== undefined
    ? ` (+${preview.insertions ?? 0} −${preview.deletions ?? 0})`
    : "";
  return [
    `<b>Откатить ${files.length} ${plural(files.length, "файл", "файла", "файлов")}${stats}?</b>`,
    "",
    ...files.slice(0, 15).map((file) => `• <code>${escapeHTML(file)}</code>`),
    ...(files.length > 15 ? [`… и ещё ${files.length - 15}`] : []),
    "",
    "Файлы вернутся к состоянию до задачи. Откатываются только правки, сделанные инструментами редактирования Claude; команды в терминале не откатываются. Сам диалог остаётся.",
  ].join("\n");
}

function nothingToRewind(preview: RewindFilesResult): string {
  return preview.error
    ? `Откатить не получится: ${preview.error}`
    : "Откатывать нечего: Claude не менял файлы своими инструментами редактирования (изменения через терминал не отслеживаются).";
}

/** The conversation is not rewound: tell Claude in the next message. */
async function noteRewind(registry: SessionRegistry, target: RewindTarget, files: string[]): Promise<void> {
  const session = await registry.getOrCreate(target.contextKey, { deferThreadStart: true });
  if (session.getInfo().threadId !== target.threadId) return;
  session.addPendingNote([
    "Пользователь откатил изменения файлов из одной из прошлых задач. Эти правки больше не действуют, файлы вернулись к прежнему состоянию:",
    ...files.map((file) => `- ${file}`),
  ].join("\n"));
  registry.updateMetadata(target.contextKey, session);
}

function resolveTarget(ctx: Context, targets: RewindTargets): RewindTarget | undefined {
  const id = ctx.match?.[1];
  const target = typeof id === "string" ? targets.get(id) : undefined;
  if (!target || target.contextKey !== contextKeyFromCtx(ctx)) return undefined;
  return target;
}

function plural(count: number, one: string, few: string, many: string): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}
