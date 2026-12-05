import { InlineKeyboard, type Bot, type Context } from "grammy";

import {
  generateHandoffNote,
  resumeCommand,
  writeHandoffMemory,
  type HandoffSource,
} from "./claude-handoff.js";
import { contextKeyFromCtx, type TelegramContextKey } from "./context-key.js";
import { friendlyErrorText } from "./error-messages.js";
import { escapeHTML } from "./format.js";
import type { ProjectRecord, ProjectStore } from "./project-store.js";
import { isWithinDirectory } from "./security.js";
import type { SessionRegistry } from "./session-registry.js";
import { safeEditMessage, safeReply } from "./telegram-api.js";

export const HANDOFF_CALLBACK = "handoff:start";
const MAX_NOTE_PREVIEW = 1_500;

type CurrentDialog = NonNullable<Awaited<ReturnType<SessionRegistry["currentDialog"]>>>;

/**
 * «💻 В VS Code / терминал»: saves a handoff note into the project's Claude
 * Code memory and tells how to resume the very same dialog there.
 */
export function registerHandoffUi(options: {
  bot: Bot<Context>;
  registry: SessionRegistry;
  projectStore?: ProjectStore;
  isBusy: (contextKey: TelegramContextKey) => boolean;
  generateNote?: typeof generateHandoffNote;
  writeMemory?: typeof writeHandoffMemory;
}): void {
  const { bot, registry, projectStore, isBusy } = options;
  const generateNote = options.generateNote ?? generateHandoffNote;
  const writeMemory = options.writeMemory ?? writeHandoffMemory;
  const running = new Set<TelegramContextKey>();

  const show = async (ctx: Context, html: string, keyboard?: InlineKeyboard): Promise<void> => {
    const plain = html.replace(/<[^>]+>/gu, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    const message = ctx.callbackQuery?.message;
    if (ctx.chat && message && !("photo" in message)) {
      await safeEditMessage(bot, ctx.chat.id, message.message_id, html, {
        fallbackText: plain,
        ...(keyboard ? { replyMarkup: keyboard } : {}),
      });
      return;
    }
    await safeReply(ctx, html, { fallbackText: plain, ...(keyboard ? { replyMarkup: keyboard } : {}) });
  };

  const start = async (ctx: Context): Promise<void> => {
    const contextKey = contextKeyFromCtx(ctx);
    if (!contextKey) return;
    if (isBusy(contextKey) || running.has(contextKey)) {
      await show(ctx, "Сначала дождись окончания текущей задачи, потом передам диалог.", menuKeyboard());
      return;
    }
    const dialog = await registry.currentDialog(contextKey);
    if (!dialog) {
      await show(
        ctx,
        "Пока нечего передавать: начни диалог со мной, и его можно будет продолжить в VS Code или терминале.",
        menuKeyboard(),
      );
      return;
    }
    const projects = await projectStore?.list().catch(() => []) ?? [];
    const project = projectForFolder(projects, dialog.workspace);
    if (project) {
      await run(ctx, contextKey, dialog, project);
      return;
    }
    const keyboard = new InlineKeyboard();
    for (const candidate of projects) {
      keyboard.text(candidate.name, `handoff:to:${candidate.id}`).row();
    }
    keyboard.text("Без проекта — только команда", "handoff:to:-").row().text("Меню", "menu:home");
    await show(
      ctx,
      [
        `<b>Передать «${escapeHTML(dialog.title)}»</b>`,
        "",
        `Диалог шёл в папке <code>${escapeHTML(dialog.workspace)}</code>, она не относится к проекту.`,
        "Для какого проекта сохранить контекст? Его подхватит новая сессия Claude Code в папке проекта.",
      ].join("\n"),
      keyboard,
    );
  };

  const run = async (
    ctx: Context,
    contextKey: TelegramContextKey,
    dialog: CurrentDialog,
    project: ProjectRecord | undefined,
  ): Promise<void> => {
    running.add(contextKey);
    try {
      let notePath: string | undefined;
      let note: string | undefined;
      if (project) {
        await show(ctx, `Готовлю передачу в «${escapeHTML(project.name)}»…`);
        note = await generateNote({
          sessionId: dialog.threadId,
          cwd: dialog.workspace,
          ...(dialog.model ? { model: dialog.model } : {}),
        });
        const source: HandoffSource = {
          sessionId: dialog.threadId,
          cwd: dialog.workspace,
          title: dialog.title,
          date: new Date(),
        };
        notePath = await writeMemory(project.workspace, note, source);
      }
      await show(ctx, renderHandoffResult(dialog, project, note), menuKeyboard());
      if (notePath) console.log(`Handoff note written: ${notePath}`);
    } catch (error) {
      await show(
        ctx,
        `<b>Не удалось передать диалог</b>\n\n${escapeHTML(friendlyErrorText(error))}`,
        new InlineKeyboard().text("Попробовать ещё раз", HANDOFF_CALLBACK).row().text("Меню", "menu:home"),
      );
    } finally {
      running.delete(contextKey);
    }
  };

  bot.command("vscode", start);

  bot.callbackQuery(HANDOFF_CALLBACK, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await start(ctx);
  });

  bot.callbackQuery(/^handoff:to:(.+)$/u, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    const contextKey = contextKeyFromCtx(ctx);
    if (!contextKey) return;
    if (isBusy(contextKey) || running.has(contextKey)) return;
    const dialog = await registry.currentDialog(contextKey);
    if (!dialog) {
      await start(ctx);
      return;
    }
    const projectId = ctx.match?.[1];
    const project = projectId && projectId !== "-"
      ? await projectStore?.get(projectId).catch(() => undefined) ?? undefined
      : undefined;
    if (projectId !== "-" && !project) {
      await show(ctx, "Проект не найден.", menuKeyboard());
      return;
    }
    await run(ctx, contextKey, dialog, project);
  });
}

/** The registered project whose folder contains the dialog folder (most specific first). */
export function projectForFolder(projects: ProjectRecord[], folder: string): ProjectRecord | undefined {
  return projects
    .filter((project) => isWithinDirectory(folder, project.workspace))
    .sort((left, right) => right.workspace.length - left.workspace.length)[0];
}

export function renderHandoffResult(
  dialog: CurrentDialog,
  project: ProjectRecord | undefined,
  note: string | undefined,
): string {
  const lines: string[] = [];
  if (project) {
    lines.push(
      `<b>Контекст передан в «${escapeHTML(project.name)}»</b>`,
      "",
      `Записка лежит в памяти проекта Claude Code: новая сессия в VS Code или терминале в папке <code>${escapeHTML(project.workspace)}</code> подхватит её сама.`,
      "",
    );
  } else {
    lines.push(`<b>Продолжить «${escapeHTML(dialog.title)}» в Claude Code</b>`, "");
  }
  lines.push(
    "<b>Весь диалог целиком</b>",
    `VS Code: открой папку <code>${escapeHTML(dialog.workspace)}</code> → Claude Code → история сессий → «${escapeHTML(dialog.title)}»`,
    `Терминал: <code>${escapeHTML(resumeCommand(dialog.workspace, dialog.threadId))}</code>`,
  );
  if (project && project.workspace !== dialog.workspace) {
    lines.push(
      "",
      `Сам диалог шёл в папке <code>${escapeHTML(dialog.workspace)}</code>, поэтому в VS Code он виден, когда открыта именно она. Диалоги через «Обсудить проект» сразу идут в папке проекта.`,
    );
  }
  if (note) {
    const preview = note.length > MAX_NOTE_PREVIEW ? `${note.slice(0, MAX_NOTE_PREVIEW - 1)}…` : note;
    lines.push("", "<b>Записка</b>", `<blockquote expandable>${escapeHTML(preview)}</blockquote>`);
  }
  return lines.join("\n");
}

function menuKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text("Меню", "menu:home");
}
