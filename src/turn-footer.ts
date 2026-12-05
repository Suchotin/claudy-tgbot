import path from "node:path";

import { InlineKeyboard } from "grammy";

import { claudeConfigDirectory } from "./claude-handoff.js";
import { effortLabel } from "./claude-preferences.js";
import type { ClaudeUsage } from "./claude-runtime.js";
import type { ClaudeSessionStatus } from "./claude-session.js";
import { readClaudeStatusSnapshot } from "./claude-status.js";
import { isWithinDirectory } from "./security.js";

/**
 * The short line under every answer: model, reasoning, context fill and plan
 * limits, plus what changed — with buttons when something needs attention.
 */
export const CONTEXT_WARNING_PERCENT = 75;
export const LIMIT_WARNING_PERCENT = 80;
const USAGE_TTL_MS = 2 * 60_000;
const MAX_LISTED_FILES = 5;

export interface TurnFooter {
  text: string;
  contextPercent?: number;
  changedFiles: string[];
  keyboard?: InlineKeyboard;
}

export function buildTurnFooter(input: {
  status: ClaudeSessionStatus;
  usage: ClaudeUsage | null;
  changedFiles: string[];
  rewindCallback?: string;
  timezone?: string;
}): TurnFooter {
  const lines: string[] = [];
  const warnings: string[] = [];
  const keyboard = new InlineKeyboard();
  let hasButtons = false;

  const summary = [
    `🧠 ${prettyModel(input.status.model)}`,
    effortLabel(input.status.reasoningEffort).toLowerCase(),
  ];
  const contextPercent = contextUsagePercent(input.status);
  if (contextPercent !== undefined) summary.push(`контекст ${contextPercent}%`);
  lines.push(summary.join(" · "));

  const limits = input.usage?.rate_limits_available ? input.usage.rate_limits : null;
  if (limits) {
    const parts: string[] = [];
    for (const [label, window] of [["5 ч", limits.five_hour], ["неделя", limits.seven_day]] as const) {
      if (!window || window.utilization === null) continue;
      const used = Math.round(window.utilization);
      parts.push(`${label} ${used}%`);
      if (used >= LIMIT_WARNING_PERCENT) {
        const reset = window.resets_at ? `, сброс ${formatReset(window.resets_at, input.timezone)}` : "";
        warnings.push(`⚠️ Лимит «${label}» израсходован на ${used}%${reset}`);
      }
    }
    if (parts.length > 0) lines.push(`⏳ лимит: ${parts.join(" · ")}`);
  }

  const changedFiles = input.changedFiles.filter((file) => !isWithinDirectory(file, claudeConfigDirectory()));
  if (changedFiles.length > 0) {
    const names = changedFiles.slice(0, MAX_LISTED_FILES).map((file) => `\`${path.basename(file)}\``);
    const more = changedFiles.length > MAX_LISTED_FILES ? ` и ещё ${changedFiles.length - MAX_LISTED_FILES}` : "";
    lines.push(`✏️ изменено файлов: ${changedFiles.length} — ${names.join(", ")}${more}`);
    if (input.rewindCallback) {
      keyboard.text("↩️ Откатить изменения", input.rewindCallback).row();
      hasButtons = true;
    }
  }

  if (contextPercent !== undefined && contextPercent >= CONTEXT_WARNING_PERCENT) {
    warnings.push(`⚠️ Контекст заполнен на ${contextPercent}%: сожми его или начни новый диалог`);
    keyboard.text("🗜 Сжать контекст", "qc:compact").text("＋ Новый диалог", "dialog:new").row();
    hasButtons = true;
  }

  return {
    text: [...lines, ...warnings].join("\n"),
    ...(contextPercent !== undefined ? { contextPercent } : {}),
    changedFiles,
    ...(hasButtons ? { keyboard } : {}),
  };
}

export function contextUsagePercent(status: ClaudeSessionStatus): number | undefined {
  const usage = status.tokenUsage;
  if (!usage?.modelContextWindow || usage.last.totalTokens <= 0) return undefined;
  return Math.min(100, Math.round((usage.last.totalTokens / usage.modelContextWindow) * 100));
}

/** claude-opus-5-5 → Opus 5.5, claude-fable-5-2[1m] → Fable 5.2 */
export function prettyModel(model: string | undefined): string {
  if (!model) return "Claude";
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/u.exec(model);
  if (!match) return model;
  const [, family = "", major, minor] = match;
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ""}`;
}

let usageCache: { value: ClaudeUsage | null; at: number } | null = null;

/** Plan limits for the footer; refreshed at most every two minutes. */
export async function cachedClaudeUsage(
  read: () => Promise<ClaudeUsage | null> = async () => (await readClaudeStatusSnapshot()).usage,
  now = Date.now(),
): Promise<ClaudeUsage | null> {
  if (usageCache && now - usageCache.at < USAGE_TTL_MS) return usageCache.value;
  const value = await Promise.race([
    read().catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000).unref?.()),
  ]);
  usageCache = { value, at: now };
  return value;
}

export function resetUsageCache(): void {
  usageCache = null;
}

/** Appends rows of another keyboard (e.g. a managed-bot action) to the footer buttons. */
export function mergeKeyboards(...keyboards: Array<InlineKeyboard | undefined>): InlineKeyboard | undefined {
  const rows = keyboards.flatMap((keyboard) => keyboard?.inline_keyboard ?? []).filter((row) => row.length > 0);
  return rows.length > 0 ? new InlineKeyboard(rows) : undefined;
}

function formatReset(value: string, timezone = "Europe/Moscow"): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: timezone,
  }).format(date);
}
