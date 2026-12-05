import type { ClaudeSessionInfo, ClaudeSessionStatus } from "./claude-session.js";
import type { ClaudyConfig } from "./config.js";
import type { AutomationSchedulerHealth } from "./automation-types.js";
import { readClaudeUsage, withControlQuery, type ClaudeUsage } from "./claude-runtime.js";
import { escapeHTML } from "./format.js";

interface RateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

interface RateLimitSnapshot {
  limitId: string | null;
  limitName: string | null;
  primary: RateLimitWindow | null;
  secondary: RateLimitWindow | null;
  planType: string | null;
}

export interface ClaudeStatusData {
  model: string;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  authType?: string;
  planType?: string;
  threadId: string | null;
  workspace: string;
  sandboxMode: ClaudyConfig["claudeSandboxMode"];
  approvalPolicy: ClaudyConfig["claudeApprovalPolicy"];
  automationModel: string;
  automationTimezone: string;
  tokenUsage?: ClaudeSessionStatus["tokenUsage"];
  rateLimits: RateLimitSnapshot[];
  automationHealth?: AutomationSchedulerHealth;
}

export interface RenderedClaudeStatus {
  html: string;
  plain: string;
}

export interface ClaudeStatusSnapshot {
  authType?: string;
  planType?: string;
  usage: ClaudeUsage | null;
}

const DEFAULT_MODEL_LABEL = "по умолчанию Claude Code";

export async function readClaudeStatusSnapshot(cwd?: string): Promise<ClaudeStatusSnapshot> {
  return withControlQuery(async (control, snapshot) => ({
    ...(snapshot.account.apiKeySource && snapshot.account.apiKeySource !== "none"
      && !snapshot.account.subscriptionType
      ? { authType: "apiKey" }
      : {}),
    ...(snapshot.account.subscriptionType ? { planType: snapshot.account.subscriptionType } : {}),
    usage: await readClaudeUsage(control),
  }), { cwd });
}

export async function readClaudeStatus(
  config: ClaudyConfig,
  sessionInfo: ClaudeSessionInfo,
  sessionStatus: ClaudeSessionStatus,
  readSnapshot: (cwd?: string) => Promise<ClaudeStatusSnapshot> = readClaudeStatusSnapshot,
): Promise<ClaudeStatusData> {
  const snapshot = await readSnapshot(sessionInfo.workspace).catch(() => ({ usage: null }) as ClaudeStatusSnapshot);
  return {
    model: sessionStatus.model ?? config.claudeModel ?? DEFAULT_MODEL_LABEL,
    reasoningEffort: sessionStatus.reasoningEffort,
    serviceTier: sessionStatus.serviceTier,
    ...(snapshot.authType ? { authType: snapshot.authType } : {}),
    ...(snapshot.planType ? { planType: snapshot.planType } : {}),
    threadId: sessionInfo.threadId,
    workspace: sessionInfo.workspace,
    sandboxMode: config.claudeSandboxMode,
    approvalPolicy: config.claudeApprovalPolicy,
    automationModel: config.automationModel ?? config.claudeModel ?? DEFAULT_MODEL_LABEL,
    automationTimezone: config.automationTimezone,
    tokenUsage: sessionStatus.tokenUsage,
    rateLimits: claudeRateLimits(snapshot.usage),
  };
}

export function claudeRateLimits(usage: ClaudeUsage | null): RateLimitSnapshot[] {
  const limits = usage?.rate_limits;
  if (!usage?.rate_limits_available || !limits) return [];
  const window = (
    value: { utilization: number | null; resets_at: string | null } | null | undefined,
    minutes: number,
  ): RateLimitWindow | null => {
    if (!value || value.utilization === null) return null;
    const reset = value.resets_at ? Date.parse(value.resets_at) : Number.NaN;
    return {
      usedPercent: value.utilization,
      windowDurationMins: minutes,
      resetsAt: Number.isFinite(reset) ? Math.floor(reset / 1_000) : null,
    };
  };
  const snapshots: RateLimitSnapshot[] = [{
    limitId: "claude",
    limitName: "Claude",
    primary: window(limits.five_hour, 300),
    secondary: window(limits.seven_day, 10_080),
    planType: usage.subscription_type,
  }];
  for (const [id, name] of [["seven_day_opus", "Opus"], ["seven_day_sonnet", "Sonnet"]] as const) {
    const scoped = window(limits[id], 10_080);
    if (scoped) snapshots.push({ limitId: id, limitName: name, primary: scoped, secondary: null, planType: null });
  }
  for (const scoped of limits.model_scoped ?? []) {
    const scopedWindow = window(scoped, 10_080);
    if (scopedWindow && scopedWindow.usedPercent > 0) {
      snapshots.push({
        limitId: `model:${scoped.display_name}`,
        limitName: scoped.display_name,
        primary: scopedWindow,
        secondary: null,
        planType: null,
      });
    }
  }
  return snapshots.filter((limit) => limit.primary || limit.secondary);
}

export function renderClaudeStatus(status: ClaudeStatusData): RenderedClaudeStatus {
  const settings = [
    `<b>Модель:</b> ${escapeHTML(status.model)}${formatEffort(status.reasoningEffort)}`,
    `<b>Доступ:</b> ${escapeHTML(formatAccess(status.sandboxMode, status.approvalPolicy))}`,
    `<b>Папка:</b> <code>${escapeHTML(status.workspace)}</code>`,
    `<b>Диалог:</b> <code>${escapeHTML(status.threadId ?? "ещё не создан")}</code>`,
    `<b>Автоматизации:</b> ${escapeHTML(status.automationModel)} · ${escapeHTML(status.automationTimezone)}`,
    ...(status.planType || status.authType
      ? [`<b>Аккаунт:</b> ${escapeHTML(formatAccount(status.authType, status.planType))}`]
      : []),
  ];
  const plainSettings = settings.map(stripTelegramHtml);
  const context = formatContext(status.tokenUsage);
  const rateLimits = status.rateLimits.flatMap(formatRateLimit);
  const automationHealth = status.automationHealth
    ? formatAutomationHealth(status.automationHealth)
    : undefined;

  const html = [
    "<b>Статус Claude</b>",
    "",
    `<blockquote>${settings.join("\n")}</blockquote>`,
    "",
    "<b>Контекст</b>",
    `<blockquote>${escapeHTML(context)}</blockquote>`,
    ...(automationHealth
      ? ["", "<b>Планировщик</b>", `<blockquote>${automationHealth.html}</blockquote>`]
      : []),
    "",
    "<b>Лимиты</b>",
    `<blockquote>${rateLimits.length > 0 ? rateLimits.join("\n\n") : "Данные о лимитах недоступны."}</blockquote>`,
  ].join("\n");
  const plain = [
    "Статус Claude",
    "",
    ...plainSettings,
    "",
    "Контекст",
    context,
    ...(automationHealth ? ["", "Планировщик", automationHealth.plain] : []),
    "",
    "Лимиты",
    ...(rateLimits.length > 0 ? rateLimits.map(stripTelegramHtml) : ["Данные о лимитах недоступны."]),
  ].join("\n");
  return { html, plain };
}

function formatAutomationHealth(health: AutomationSchedulerHealth): RenderedClaudeStatus {
  const state = health.status === "healthy"
    ? "работает"
    : health.status === "starting"
      ? "запускается"
      : "требует внимания";
  const tick = health.lastSuccessfulTickAt
    ? ` · тик ${formatAge(health.lastSuccessfulTickAt)} назад`
    : "";
  const queue = health.dueCount > 0 || health.activeWorkers > 0 || health.queuedClaims > 0
    ? `\nЗапущено: ${health.activeWorkers} · ожидает: ${health.dueCount + health.queuedClaims}`
    : "\nОчередь пуста";
  const error = health.status === "degraded" && health.lastTickError
    ? `\nОшибка: ${health.lastTickError}`
    : "";
  const plain = `${state}${tick}${queue}${error}`;
  return { html: escapeHTML(plain), plain };
}

function formatAge(value: string, now = new Date()): string {
  const seconds = Math.max(0, Math.floor((now.getTime() - new Date(value).getTime()) / 1_000));
  if (seconds < 60) return `${seconds}с`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}м`;
  return `${Math.floor(minutes / 60)}ч`;
}

function formatRateLimit(limit: RateLimitSnapshot): string[] {
  const name = limit.limitName ?? limit.limitId ?? "Лимит";
  return [limit.primary, limit.secondary]
    .filter((window): window is RateLimitWindow => Boolean(window))
    .map((window) => {
      const remaining = Math.round(Math.max(0, Math.min(100, 100 - window.usedPercent)));
      const duration = formatWindowDuration(window.windowDurationMins);
      const reset = window.resetsAt ? `\nСброс: ${formatResetTime(window.resetsAt)}` : "";
      return `<b>${escapeHTML(name)}${duration ? ` · ${escapeHTML(duration)}` : ""}:</b> ${remaining}% осталось${reset}`;
    });
}

function formatContext(tokenUsage: ClaudeSessionStatus["tokenUsage"]): string {
  if (!tokenUsage?.modelContextWindow) return "Появится после следующего ответа Claude.";
  const used = Math.min(tokenUsage.last.totalTokens, tokenUsage.modelContextWindow);
  const remaining = Math.max(0, tokenUsage.modelContextWindow - used);
  const remainingPercent = Math.round((remaining / tokenUsage.modelContextWindow) * 100);
  return `${remainingPercent}% свободно · ${formatTokens(used)} / ${formatTokens(tokenUsage.modelContextWindow)}`;
}

function formatTokens(value: number): string {
  if (value < 1_000) return String(value);
  const thousands = value / 1_000;
  return `${thousands >= 10 ? Math.round(thousands) : thousands.toFixed(1).replace(".0", "")} тыс.`;
}

function formatWindowDuration(minutes: number | null): string | undefined {
  if (!minutes) return undefined;
  if (minutes === 10_080) return "неделя";
  if (minutes % 1_440 === 0) return `${minutes / 1_440} дн.`;
  if (minutes % 60 === 0) return `${minutes / 60} ч.`;
  return `${minutes} мин.`;
}

function formatResetTime(timestampSeconds: number): string {
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(timestampSeconds * 1_000));
}

function formatEffort(effort: string | null | undefined): string {
  return effort ? ` · ${escapeHTML(effort)}` : "";
}

function formatAccess(
  sandboxMode: ClaudyConfig["claudeSandboxMode"],
  approvalPolicy: ClaudyConfig["claudeApprovalPolicy"],
): string {
  const mode = {
    "read-only": "только чтение",
    "workspace-write": "авто (Claude сам решает, что безопасно)",
    "danger-full-access": "полный доступ",
  }[sandboxMode];
  if (sandboxMode === "danger-full-access") return mode;
  const approval = approvalPolicy === "never" ? "без подтверждений" : "остальное — с подтверждением в Telegram";
  return `${mode} · ${approval}`;
}

function formatAccount(authType: string | undefined, planType: string | undefined): string {
  if (authType === "apiKey") return "Anthropic API";
  if (!planType) return "Claude";
  const normalized = planType.trim().replace(/^claude\s+/i, "");
  return `Claude ${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`;
}

function stripTelegramHtml(value: string): string {
  return value.replace(/<[^>]+>/g, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}
