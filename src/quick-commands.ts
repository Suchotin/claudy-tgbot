import { randomUUID } from "node:crypto";

import { InlineKeyboard, type Bot, type Context } from "grammy";

import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk";

import { effortLabel, isEffortLevel } from "./claude-preferences.js";
import { withControlQuery } from "./claude-runtime.js";
import { renderEffortScreen } from "./claude-settings-ui.js";
import { renderClaudeStatus } from "./claude-status.js";
import { contextKeyFromCtx } from "./context-key.js";
import { escapeHTML } from "./format.js";
import type { SessionRegistry } from "./session-registry.js";
import type { TaskController } from "./task-controller.js";
import { safeReply } from "./telegram-api.js";

/** Telegram commands of the bot itself; everything else starting with «/» may be a Claude Code command. */
export const BOT_COMMANDS = [
  { command: "menu", description: "Открыть меню" },
  { command: "new", description: "Новый диалог" },
  { command: "plan", description: "Сначала план: вкл/выкл, или /plan задача" },
  { command: "effort", description: "Уровень рассуждений: /effort high" },
  { command: "model", description: "Модель: /model opus" },
  { command: "compact", description: "Сжать контекст диалога" },
  { command: "skills", description: "Навыки и команды Claude Code" },
  { command: "status", description: "Модель, контекст и лимиты" },
  { command: "vscode", description: "Продолжить диалог в VS Code / терминале" },
] as const;

const COMMAND_CACHE_TTL_MS = 10 * 60_000;
const MAX_SKILL_BUTTONS = 24;
/** Built-in Claude Code commands that make sense from Telegram. */
const USEFUL_BUILTINS = new Set(["compact", "context", "init", "review", "security-review", "code-review", "simplify", "debug", "verify"]);

type CommandLister = (cwd: string) => Promise<SlashCommand[]>;

export class ClaudeCommandCatalog {
  private readonly cache = new Map<string, { commands: SlashCommand[]; at: number }>();

  constructor(
    private readonly list: CommandLister = (cwd) => withControlQuery((control) => control.supportedCommands(), { cwd }),
  ) {}

  async commands(cwd: string): Promise<SlashCommand[]> {
    const cached = this.cache.get(cwd);
    if (cached && Date.now() - cached.at < COMMAND_CACHE_TTL_MS) return cached.commands;
    const commands = await this.list(cwd);
    this.cache.set(cwd, { commands, at: Date.now() });
    return commands;
  }

  async find(cwd: string, name: string): Promise<SlashCommand | undefined> {
    const commands = await this.commands(cwd);
    return commands.find((command) => command.name === name || command.aliases?.includes(name));
  }
}

/** «/name args@bot» → { name, args } */
export function parseSlashText(text: string): { name: string; args: string } | null {
  const match = /^\/([A-Za-z0-9_:.-]+)(?:@\w+)?(?:\s+([\s\S]*))?$/u.exec(text.trim());
  if (!match?.[1]) return null;
  return { name: match[1], args: match[2]?.trim() ?? "" };
}

export function registerQuickCommands(options: {
  bot: Bot<Context>;
  registry: SessionRegistry;
  tasks: TaskController;
  catalog?: ClaudeCommandCatalog;
}): void {
  const { bot, registry, tasks } = options;
  const catalog = options.catalog ?? new ClaudeCommandCatalog();
  const skillButtons = new Map<string, string>();

  const reply = (ctx: Context, html: string, keyboard?: InlineKeyboard) => safeReply(ctx, html, {
    fallbackText: html.replace(/<[^>]+>/gu, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"),
    ...(keyboard ? { replyMarkup: keyboard } : {}),
  });

  const enqueueClaudeCommand = async (ctx: Context, text: string): Promise<void> => {
    const contextSession = await tasks.getContextSession(ctx, { deferThreadStart: true });
    if (!contextSession || !ctx.chat) return;
    await tasks.enqueue(ctx, contextSession.contextKey, ctx.chat.id, contextSession.session, {
      text,
      rawCommand: true,
    }, { queueDisplayText: text });
  };

  bot.command("new", async (ctx) => {
    const contextKey = contextKeyFromCtx(ctx);
    if (!contextKey) return;
    if (tasks.isBusy(contextKey)) {
      await reply(ctx, "Сначала дождись окончания текущей задачи.");
      return;
    }
    await registry.startNewDialog(contextKey);
    await reply(ctx, "＋ Начал новый диалог. Пиши задачу.");
  });

  bot.command("effort", async (ctx) => {
    const contextKey = contextKeyFromCtx(ctx);
    if (!contextKey) return;
    const arg = ctx.match.trim().toLowerCase();
    if (arg) {
      const level = arg === "default" || arg === "auto" ? "" : arg;
      if (level && !isEffortLevel(level)) {
        await reply(ctx, "Уровни: <code>low</code>, <code>medium</code>, <code>high</code>, <code>xhigh</code>, <code>max</code> или <code>default</code>.");
        return;
      }
      await registry.setPreferences(contextKey, { reasoningEffort: level });
      await reply(ctx, `🧠 Рассуждения: <b>${escapeHTML(effortLabel(level || undefined))}</b>`);
      return;
    }
    const view = renderEffortScreen(await registry.listModels().catch(() => []), registry.getPreferences(contextKey));
    await reply(ctx, view.html, view.keyboard);
  });

  bot.command("model", async (ctx) => {
    const contextKey = contextKeyFromCtx(ctx);
    if (!contextKey) return;
    const models = await registry.listModels().catch(() => []);
    const arg = ctx.match.trim().toLowerCase();
    if (arg) {
      const model = models.find((candidate) => (
        candidate.model.toLowerCase() === arg || candidate.displayName.toLowerCase() === arg
      ));
      await registry.setPreferences(contextKey, { model: model?.model ?? arg });
      await reply(ctx, `Модель: <b>${escapeHTML(model?.displayName ?? arg)}</b>`);
      return;
    }
    const current = registry.getPreferences(contextKey).model;
    const keyboard = new InlineKeyboard();
    for (const model of models) {
      const active = model.model === current || (!current && model.isDefault);
      keyboard.text(active ? { text: `${model.displayName} · выбрана`, style: "primary" } : model.displayName,
        `settings:model:set:${model.model}`).row();
    }
    await reply(ctx, "<b>Модель</b>\n\nДля следующих задач в этом диалоге. Быстро: <code>/model opus</code>", keyboard);
  });

  bot.command("plan", async (ctx) => {
    const contextKey = contextKeyFromCtx(ctx);
    if (!contextKey || !ctx.chat) return;
    const task = ctx.match.trim();
    if (task) {
      const contextSession = await tasks.getContextSession(ctx, { deferThreadStart: true });
      if (!contextSession) return;
      await tasks.enqueue(ctx, contextKey, ctx.chat.id, contextSession.session, { text: task, planFirst: true }, {
        queueDisplayText: task,
      });
      return;
    }
    const planMode = !registry.getPreferences(contextKey).planMode;
    await registry.setPreferences(contextKey, { planMode });
    await reply(ctx, planMode
      ? "📝 <b>Сначала план: включено.</b>\n\nClaude будет присылать план на подтверждение, прежде чем что-то менять. Выключить: /plan"
      : "📝 <b>Сначала план: выключено.</b>\n\nДля одной задачи: <code>/plan что сделать</code>");
  });

  bot.command("compact", async (ctx) => {
    const instructions = ctx.match.trim();
    await enqueueClaudeCommand(ctx, `/compact${instructions ? ` ${instructions}` : ""}`);
  });

  bot.callbackQuery("qc:compact", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Сжимаю контекст" }).catch(() => {});
    await enqueueClaudeCommand(ctx, "/compact");
  });

  bot.command("status", async (ctx) => {
    const contextKey = contextKeyFromCtx(ctx);
    if (!contextKey) return;
    const status = await registry.readStatus(contextKey);
    await reply(ctx, renderClaudeStatus(status).html);
  });

  bot.command("skills", async (ctx) => {
    const contextKey = contextKeyFromCtx(ctx);
    if (!contextKey) return;
    const session = await registry.getOrCreate(contextKey, { deferThreadStart: true });
    let commands: SlashCommand[];
    try {
      commands = await catalog.commands(session.getCurrentWorkspace());
    } catch {
      await reply(ctx, "Не удалось получить список команд Claude Code.");
      return;
    }
    const skills = commands.filter((command) => !command.builtin && !command.name.startsWith("__"));
    const builtins = commands.filter((command) => command.builtin && USEFUL_BUILTINS.has(command.name));
    const keyboard = new InlineKeyboard();
    for (const command of [...skills, ...builtins].slice(0, MAX_SKILL_BUTTONS)) {
      const id = randomUUID().replaceAll("-", "").slice(0, 10);
      skillButtons.set(id, command.name);
      keyboard.text(`/${command.name}`, `sk:${id}`).row();
    }
    const lines = [
      "<b>Навыки и команды Claude Code</b>",
      "",
      "Отправь <code>/имя аргументы</code> или нажми кнопку. Работают и твои навыки, и команды Claude Code.",
      "",
      ...skills.slice(0, 30).map((command) => `<b>/${escapeHTML(command.name)}</b>${command.argumentHint ? ` <i>${escapeHTML(command.argumentHint)}</i>` : ""} — ${escapeHTML(shorten(command.description, 90))}`),
      ...(builtins.length > 0 ? ["", `Встроенные: ${builtins.map((command) => `/${command.name}`).join(" ")}`] : []),
    ];
    await reply(ctx, lines.join("\n"), keyboard);
  });

  bot.callbackQuery(/^sk:([a-f0-9]{10})$/u, async (ctx) => {
    const name = skillButtons.get(ctx.match?.[1] ?? "");
    if (!name) {
      await ctx.answerCallbackQuery({ text: "Список устарел, открой /skills заново" }).catch(() => {});
      return;
    }
    const contextKey = contextKeyFromCtx(ctx);
    const session = contextKey ? await registry.getOrCreate(contextKey, { deferThreadStart: true }) : undefined;
    const command = session ? await catalog.find(session.getCurrentWorkspace(), name).catch(() => undefined) : undefined;
    if (command?.argumentHint && !/^\[.*\]$/u.test(command.argumentHint.trim())) {
      await ctx.answerCallbackQuery().catch(() => {});
      await reply(ctx, `Отправь: <code>/${escapeHTML(name)} ${escapeHTML(command.argumentHint)}</code>`);
      return;
    }
    await ctx.answerCallbackQuery({ text: `Запускаю /${name}` }).catch(() => {});
    await enqueueClaudeCommand(ctx, `/${name}`);
  });

  // Any other «/name …» that Claude Code knows (skills, /init, /review …) goes to Claude as is.
  bot.on("message:text", async (ctx, next) => {
    const parsed = parseSlashText(ctx.message.text);
    if (!parsed) {
      await next();
      return;
    }
    const contextKey = contextKeyFromCtx(ctx);
    if (!contextKey) return;
    const session = await registry.getOrCreate(contextKey, { deferThreadStart: true });
    const command = await catalog.find(session.getCurrentWorkspace(), parsed.name).catch(() => undefined);
    if (!command) {
      await reply(ctx, `Не знаю команду <code>/${escapeHTML(parsed.name)}</code>. Команды Claude Code: /skills`);
      return;
    }
    await enqueueClaudeCommand(ctx, `/${command.name}${parsed.args ? ` ${parsed.args}` : ""}`);
  });
}

function shorten(value: string, max: number): string {
  const line = value.replace(/\s+/gu, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}
