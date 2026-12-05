import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import { baseQueryOptions } from "./claude-runtime.js";

/**
 * Handing a Telegram dialog over to Claude Code in VS Code or the terminal.
 *
 * Claude Code keeps an automatic memory per project folder
 * (~/.claude/projects/<folder>/memory/, indexed by MEMORY.md) and loads it into
 * every session started in that folder. A handoff note written there reaches
 * any new session in VS Code or the CLI; the full dialog itself can be resumed
 * with `claude --resume <id>`.
 */
export const HANDOFF_MEMORY_FILE = "telegram-handoff.md";
const MEMORY_INDEX_FILE = "MEMORY.md";

const HANDOFF_PROMPT = [
  "Пользователь продолжит эту работу в Claude Code (VS Code или терминал) в новой сессии, которая не видит этот диалог.",
  "Составь передаточную записку, чтобы новая сессия сразу продолжила с того же места:",
  "- цель и контекст задачи;",
  "- принятые решения и договорённости (с причинами, если они важны);",
  "- что уже сделано: изменённые файлы, команды, результаты;",
  "- текущее состояние и открытые вопросы;",
  "- следующий шаг.",
  "Пиши кратко, по-русски, в Markdown, без вступления и без обращения к пользователю. Не выдумывай того, чего не было в диалоге. Не больше 350 слов.",
].join("\n");

export type HandoffQuery = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

/**
 * Asks Claude for a handoff note from a forked, unsaved copy of the session:
 * the original dialog is not touched and no extra session is stored.
 */
export async function generateHandoffNote(options: {
  sessionId: string;
  cwd: string;
  model?: string;
  timeoutMs?: number;
  run?: HandoffQuery;
}): Promise<string> {
  const run = options.run ?? ((params) => query(params));
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), options.timeoutMs ?? 120_000);
  try {
    for await (const message of run({
      prompt: HANDOFF_PROMPT,
      options: {
        ...baseQueryOptions(),
        abortController,
        cwd: options.cwd,
        resume: options.sessionId,
        forkSession: true,
        persistSession: false,
        tools: [],
        maxTurns: 1,
        effort: "low",
        ...(options.model && options.model !== "default" ? { model: options.model } : {}),
      },
    })) {
      if (message.type !== "result") continue;
      if (message.subtype !== "success" || message.is_error || !message.result.trim()) {
        throw new Error(
          message.subtype === "success"
            ? message.result || "Claude не вернул записку"
            : message.errors.join("; ") || message.subtype,
        );
      }
      return message.result.trim();
    }
    throw new Error("Claude не вернул записку");
  } catch (error) {
    if (abortController.signal.aborted) throw new Error("Claude не успел подготовить записку");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function claudeConfigDirectory(): string {
  return process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
}

/** Mirrors how Claude Code names per-folder project directories. */
export function claudeProjectMemoryDirectory(
  workspace: string,
  configDirectory = claudeConfigDirectory(),
): string {
  const name = path.resolve(workspace).replace(/[^a-zA-Z0-9]/gu, "-");
  return path.join(configDirectory, "projects", name, "memory");
}

export interface HandoffSource {
  sessionId: string;
  cwd: string;
  title: string;
  date: Date;
}

export function renderHandoffMemory(note: string, source: HandoffSource): string {
  return [
    "---",
    "name: telegram-handoff",
    "description: Последняя передача работы из Telegram-бота Клоди — что сделано и на чём остановились",
    "metadata:",
    "  type: project",
    "---",
    "",
    note.trim(),
    "",
    `Источник: диалог Клоди «${source.title}» от ${formatDate(source.date)} (сессия ${source.sessionId}, папка ${source.cwd}).`,
    `Весь диалог целиком: \`cd ${shellQuote(source.cwd)} && claude --resume ${source.sessionId}\`.`,
    "",
  ].join("\n");
}

export function handoffIndexLine(source: HandoffSource): string {
  return `- [Передача из Telegram (Клоди)](${HANDOFF_MEMORY_FILE}) — ${formatDate(source.date)}: на чём остановились в диалоге «${source.title}»`;
}

/** Replaces the existing handoff line of MEMORY.md or appends a new one. */
export function upsertMemoryIndex(index: string, line: string): string {
  const lines = index.split("\n");
  const position = lines.findIndex((candidate) => candidate.includes(`(${HANDOFF_MEMORY_FILE})`));
  if (position >= 0) {
    lines[position] = line;
    return lines.join("\n");
  }
  const trimmed = index.replace(/\s+$/u, "");
  return trimmed ? `${trimmed}\n${line}\n` : `${line}\n`;
}

/** Writes the note into the project's Claude Code memory and returns its path. */
export async function writeHandoffMemory(
  projectWorkspace: string,
  note: string,
  source: HandoffSource,
  configDirectory = claudeConfigDirectory(),
): Promise<string> {
  const directory = claudeProjectMemoryDirectory(projectWorkspace, configDirectory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const notePath = path.join(directory, HANDOFF_MEMORY_FILE);
  await writeAtomically(notePath, renderHandoffMemory(note, source));
  const indexPath = path.join(directory, MEMORY_INDEX_FILE);
  const index = await readFile(indexPath, "utf8").catch(() => "");
  await writeAtomically(indexPath, upsertMemoryIndex(index, handoffIndexLine(source)));
  return notePath;
}

export function resumeCommand(cwd: string, sessionId: string): string {
  return `cd ${shellQuote(cwd)} && claude --resume ${sessionId}`;
}

async function writeAtomically(target: string, contents: string): Promise<void> {
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, contents, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, target);
}

function shellQuote(value: string): string {
  return /^[\w./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function formatDate(date: Date): string {
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: process.env.CLAUDY_TIMEZONE?.trim() || "Europe/Moscow",
  }).format(date);
}
