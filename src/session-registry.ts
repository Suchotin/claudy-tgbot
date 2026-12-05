import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  getSessionInfo,
  listSessions,
  renameSession,
  type SDKSessionInfo,
} from "@anthropic-ai/claude-agent-sdk";

import type { DynamicToolHandler, DynamicToolSpec } from "./agent-tools.js";
import { withControlQuery } from "./claude-runtime.js";
import { ClaudeAuthService } from "./claude-auth.js";
import { ClaudeSessionService, type SessionDependencies } from "./claude-session.js";
import { readClaudeStatus, type ClaudeStatusData } from "./claude-status.js";
import type { ClaudyConfig } from "./config.js";
import {
  defaultClaudePreferences,
  modelOptionFromClaude,
  normalizeClaudePreferences,
  type ClaudeModelOption,
  type ClaudePreferences,
} from "./claude-preferences.js";
import type { TelegramContextKey } from "./context-key.js";
import { generateDialogTitle, provisionalDialogTitle } from "./dialog-title.js";
import { isWithinAnyDirectory } from "./security.js";

interface DialogMetadata {
  threadId: string;
  workspace: string;
  title: string;
  titleGenerated: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface DialogSummary extends DialogMetadata {
  current: boolean;
  /** Started outside the bot (Claude Code in VS Code or the terminal). */
  external?: boolean;
}

/** Automation runs are titled like this; they are not offered as dialogs. */
export const AUTOMATION_SESSION_TITLE_PREFIX = "Автоматизация:";
const EXTERNAL_SESSION_LIMIT = 8;
const EXTERNAL_SESSION_SCAN = 60;

export interface ContextMetadata {
  contextKey: TelegramContextKey;
  threadId: string | null;
  workspace: string;
  updatedAt: number;
  pendingInitialContext?: string;
  dialogs?: DialogMetadata[];
  preferences?: ClaudePreferences;
}

/** Claude Code calls the registry needs; injectable for tests. */
export interface ClaudeSessionStore {
  listModels(): Promise<ClaudeModelOption[]>;
  getSessionInfo(sessionId: string): Promise<SDKSessionInfo | undefined>;
  renameSession(sessionId: string, title: string): Promise<void>;
  /** Recent Claude Code sessions across all project folders on this machine. */
  listRecentSessions(limit: number): Promise<SDKSessionInfo[]>;
}

const MODEL_CACHE_TTL_MS = 10 * 60_000;

export const defaultClaudeSessionStore: ClaudeSessionStore = {
  listModels: () => withControlQuery(async (_control, snapshot) => (
    snapshot.models.map(modelOptionFromClaude)
  )),
  getSessionInfo: (sessionId) => getSessionInfo(sessionId),
  renameSession: (sessionId, title) => renameSession(sessionId, title),
  listRecentSessions: (limit) => listSessions({ limit, includeProgrammatic: false }),
};

export interface SessionRegistryExtensions {
  dynamicTools?: DynamicToolSpec[];
  developerInstructions?: string;
  dynamicToolHandler?: DynamicToolHandler;
  claude?: ClaudeSessionStore;
  sessionDependencies?: SessionDependencies;
}

export class SessionRegistry {
  private readonly sessions = new Map<TelegramContextKey, ClaudeSessionService>();
  private readonly metadata = new Map<TelegramContextKey, ContextMetadata>();
  private readonly claude: ClaudeSessionStore;
  private modelCache: { models: ClaudeModelOption[]; expiresAt: number } | null = null;
  readonly auth: ClaudeAuthService;
  private readonly persistPath: string;

  constructor(
    private readonly config: ClaudyConfig,
    private readonly extensions: SessionRegistryExtensions = {},
  ) {
    this.persistPath = path.join(config.workspace, ".claudy-tgbot", "contexts.json");
    this.claude = extensions.claude ?? defaultClaudeSessionStore;
    this.auth = new ClaudeAuthService(Boolean(config.claudeApiKey));
    this.loadPersistedMetadata();
  }

  async getOrCreate(
    contextKey: TelegramContextKey,
    options?: {
      deferThreadStart?: boolean;
    },
  ): Promise<ClaudeSessionService> {
    let session = this.sessions.get(contextKey);
    if (session) {
      return session;
    }

    const meta = this.metadata.get(contextKey);
    session = await ClaudeSessionService.create(
      this.config,
      {
        workspace: meta?.workspace,
        deferThreadStart: options?.deferThreadStart && !meta?.threadId,
        resumeThreadId: meta?.threadId ?? undefined,
        pendingInitialContext: meta?.pendingInitialContext,
        dynamicTools: this.extensions.dynamicTools,
        dynamicToolHandler: this.extensions.dynamicToolHandler,
        developerInstructions: this.extensions.developerInstructions,
        preferences: normalizeClaudePreferences(meta?.preferences, this.config),
      },
      this.extensions.sessionDependencies,
    );

    this.sessions.set(contextKey, session);
    return session;
  }

  get(contextKey: TelegramContextKey): ClaudeSessionService | undefined {
    return this.sessions.get(contextKey);
  }

  async readStatus(contextKey: TelegramContextKey): Promise<ClaudeStatusData> {
    const session = await this.getOrCreate(contextKey, { deferThreadStart: true });
    return readClaudeStatus(
      this.config,
      session.getInfo(),
      session.getStatus(),
    );
  }

  getPreferences(contextKey: TelegramContextKey): ClaudePreferences {
    return normalizeClaudePreferences(this.metadata.get(contextKey)?.preferences, this.config);
  }

  async setPreferences(
    contextKey: TelegramContextKey,
    patch: Partial<ClaudePreferences>,
  ): Promise<ClaudePreferences> {
    const current = this.getPreferences(contextKey);
    const next = normalizeClaudePreferences({ ...current, ...patch }, this.config);
    const metadata = this.metadata.get(contextKey);
    if (metadata) {
      metadata.preferences = next;
      metadata.updatedAt = Date.now();
    } else {
      this.metadata.set(contextKey, {
        contextKey,
        threadId: null,
        workspace: this.config.workspace,
        updatedAt: Date.now(),
        dialogs: [],
        preferences: next,
      });
    }
    const session = this.sessions.get(contextKey);
    if (session) session.setPreferences(next);
    this.persistMetadata();
    return next;
  }

  async listModels(): Promise<ClaudeModelOption[]> {
    if (this.modelCache && this.modelCache.expiresAt > Date.now()) return this.modelCache.models;
    const models = (await this.claude.listModels()).filter(isClaudeModelOption);
    this.modelCache = { models, expiresAt: Date.now() + MODEL_CACHE_TTL_MS };
    return models;
  }

  findContextByThreadId(threadId: string): { contextKey: TelegramContextKey } | undefined {
    for (const [contextKey, metadata] of this.metadata) {
      if (
        metadata.threadId === threadId
        || metadata.dialogs?.some((dialog) => dialog.threadId === threadId)
      ) {
        return { contextKey };
      }
    }
    return undefined;
  }

  updateMetadata(
    contextKey: TelegramContextKey,
    session: ClaudeSessionService,
    options?: { titleSource?: string },
  ): void {
    const info = session.getInfo();
    const previous = this.metadata.get(contextKey);
    const now = Date.now();
    const dialogs = [...(previous?.dialogs ?? [])];
    if (info.threadId) {
      const index = dialogs.findIndex((dialog) => dialog.threadId === info.threadId);
      const existing = index >= 0 ? dialogs[index] : undefined;
      const next: DialogMetadata = {
        threadId: info.threadId,
        workspace: info.workspace,
        title: existing?.title ?? provisionalDialogTitle(options?.titleSource),
        titleGenerated: existing?.titleGenerated ?? false,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      if (index >= 0) dialogs[index] = next;
      else dialogs.push(next);
    }
    this.metadata.set(contextKey, {
      contextKey,
      threadId: info.threadId,
      workspace: info.workspace,
      updatedAt: now,
      ...(info.pendingInitialContext
        ? { pendingInitialContext: info.pendingInitialContext }
        : {}),
      dialogs,
      preferences: previous?.preferences ?? defaultClaudePreferences(this.config),
    });
    this.persistMetadata();
  }

  async listDialogs(contextKey: TelegramContextKey): Promise<DialogSummary[]> {
    const metadata = this.metadata.get(contextKey);
    if (!metadata) return this.listExternalDialogs();

    const hydrated = await Promise.all(metadata.dialogs?.map(async (dialog) => {
      try {
        const info = await this.claude.getSessionInfo(dialog.threadId);
        // Not written yet (no finished turn) or removed: keep what we know.
        if (!info) return dialog;
        if (info.archived) return null;
        const claudeTitle = dialog.titleGenerated ? undefined : info.customTitle?.trim();
        return {
          ...dialog,
          workspace: info.cwd || dialog.workspace,
          title: dialog.titleGenerated
            ? dialog.title
            : claudeTitle || dialog.title || provisionalDialogTitle(info.firstPrompt ?? info.summary),
          titleGenerated: dialog.titleGenerated,
          createdAt: info.createdAt ?? dialog.createdAt,
          updatedAt: Math.max(info.lastModified ?? 0, dialog.updatedAt),
        };
      } catch (error) {
        console.warn(`Failed to read dialog ${dialog.threadId}:`, error instanceof Error ? error.message : String(error));
        return dialog;
      }
    }) ?? []);
    const dialogs = hydrated.filter((dialog): dialog is DialogMetadata => dialog !== null);
    metadata.dialogs = dialogs;
    this.persistMetadata();
    const own: DialogSummary[] = dialogs
      .map((dialog) => ({ ...dialog, current: dialog.threadId === metadata.threadId }));
    return [...own, ...await this.listExternalDialogs()]
      .sort((left, right) => right.updatedAt - left.updatedAt);
  }

  /**
   * Sessions started in Claude Code itself (VS Code, terminal) inside the
   * approved directories, so a conversation can move from the editor to Telegram.
   */
  private async listExternalDialogs(): Promise<DialogSummary[]> {
    let sessions: SDKSessionInfo[];
    try {
      sessions = await this.claude.listRecentSessions(EXTERNAL_SESSION_SCAN);
    } catch (error) {
      console.warn("Failed to list Claude Code sessions:", error instanceof Error ? error.message : String(error));
      return [];
    }
    return sessions
      .filter((session) => this.isOfferableExternalSession(session))
      .slice(0, EXTERNAL_SESSION_LIMIT)
      .map((session) => ({
        threadId: session.sessionId,
        workspace: session.cwd!,
        title: externalSessionTitle(session),
        titleGenerated: true,
        createdAt: session.createdAt ?? session.lastModified,
        updatedAt: session.lastModified,
        current: false,
        external: true,
      }));
  }

  private isOfferableExternalSession(session: SDKSessionInfo): boolean {
    if (session.archived || !session.cwd) return false;
    if (session.customTitle?.startsWith(AUTOMATION_SESSION_TITLE_PREFIX)) return false;
    if (this.findContextByThreadId(session.sessionId)) return false;
    return isWithinAnyDirectory(session.cwd, this.config.approvedDirectories);
  }

  /** The dialog this Telegram context is in, if it already has a saved transcript. */
  async currentDialog(contextKey: TelegramContextKey): Promise<{
    threadId: string;
    workspace: string;
    title: string;
    model?: string;
  } | null> {
    const session = await this.getOrCreate(contextKey, { deferThreadStart: true });
    const info = session.getInfo();
    if (!info.threadId) return null;
    const stored = await this.claude.getSessionInfo(info.threadId).catch(() => undefined);
    if (!stored) return null;
    const dialog = this.metadata.get(contextKey)?.dialogs
      ?.find((candidate) => candidate.threadId === info.threadId);
    const model = this.getPreferences(contextKey).model;
    return {
      threadId: info.threadId,
      workspace: stored.cwd || info.workspace,
      title: dialog?.title || externalSessionTitle(stored),
      ...(model ? { model } : {}),
    };
  }

  async startNewDialog(contextKey: TelegramContextKey): Promise<void> {
    const session = await this.getOrCreate(contextKey, { deferThreadStart: true });
    await session.newThread(this.config.workspace);
    this.updateMetadata(contextKey, session);
  }

  async switchDialog(contextKey: TelegramContextKey, threadId: string): Promise<void> {
    const metadata = this.metadata.get(contextKey);
    const dialog = metadata?.dialogs?.find((candidate) => candidate.threadId === threadId)
      ?? await this.adoptExternalDialog(contextKey, threadId);
    if (!dialog) throw new Error("Диалог не найден");
    const session = await this.getOrCreate(contextKey, { deferThreadStart: true });
    await session.resumeThread(threadId, dialog.workspace);
    this.updateMetadata(contextKey, session);
  }

  /** Records a VS Code / terminal session as a dialog of this Telegram context. */
  private async adoptExternalDialog(
    contextKey: TelegramContextKey,
    threadId: string,
  ): Promise<DialogMetadata | undefined> {
    if (this.findContextByThreadId(threadId)) return undefined;
    const info = await this.claude.getSessionInfo(threadId);
    if (!info || !this.isOfferableExternalSession(info)) return undefined;
    const dialog: DialogMetadata = {
      threadId,
      workspace: info.cwd!,
      title: externalSessionTitle(info),
      titleGenerated: true,
      createdAt: info.createdAt ?? info.lastModified,
      updatedAt: info.lastModified,
    };
    const metadata = this.metadata.get(contextKey);
    if (metadata) {
      metadata.dialogs = [...(metadata.dialogs ?? []), dialog];
    } else {
      this.metadata.set(contextKey, {
        contextKey,
        threadId: null,
        workspace: this.config.workspace,
        updatedAt: Date.now(),
        dialogs: [dialog],
        preferences: defaultClaudePreferences(this.config),
      });
    }
    return dialog;
  }

  async ensureDialogTitle(
    contextKey: TelegramContextKey,
    threadId: string,
    source: string | undefined,
  ): Promise<void> {
    if (!source) return;
    const metadata = this.metadata.get(contextKey);
    const dialog = metadata?.dialogs?.find((candidate) => candidate.threadId === threadId);
    if (!dialog || dialog.titleGenerated) return;

    const title = await generateDialogTitle(source);
    if (!title) return;
    await this.claude.renameSession(threadId, title);
    const current = this.metadata.get(contextKey)?.dialogs
      ?.find((candidate) => candidate.threadId === threadId);
    if (!current) return;
    current.title = title;
    current.titleGenerated = true;
    this.persistMetadata();
  }

  disposeAll(): void {
    for (const session of this.sessions.values()) {
      session.dispose();
    }
    this.sessions.clear();
    this.auth.dispose();
  }

  private persistMetadata(): void {
    try {
      const dir = path.dirname(this.persistPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const data = [...this.metadata.values()];
      const contents = `${JSON.stringify(data, null, 2)}\n`;
      writeJsonAtomically(this.persistPath, contents);
      writeJsonAtomically(`${this.persistPath}.bak`, contents);
    } catch (error) {
      console.warn(
        "Failed to persist context metadata:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private loadPersistedMetadata(): void {
    if (!existsSync(this.persistPath)) return;
    let data: ContextMetadata[];
    try {
      data = parsePersistedMetadata(readFileSync(this.persistPath, "utf8"));
    } catch (error) {
      console.warn(
        "Failed to read context metadata; trying backup:",
        error instanceof Error ? error.message : String(error),
      );
      const backupPath = `${this.persistPath}.bak`;
      if (!existsSync(backupPath)) return;
      try {
        data = parsePersistedMetadata(readFileSync(backupPath, "utf8"));
        console.warn("Context metadata restored from backup");
      } catch (backupError) {
        console.warn(
          "Failed to read context metadata backup:",
          backupError instanceof Error ? backupError.message : String(backupError),
        );
        return;
      }
    }
    for (const entry of data) {
      if (!entry.contextKey) continue;
      const dialogs = Array.isArray(entry.dialogs) ? entry.dialogs : [];
      if (entry.threadId && !dialogs.some((dialog) => dialog.threadId === entry.threadId)) {
        dialogs.push({
          threadId: entry.threadId,
          workspace: entry.workspace,
          title: "Новый диалог",
          titleGenerated: false,
          createdAt: entry.updatedAt,
          updatedAt: entry.updatedAt,
        });
      }
      this.metadata.set(entry.contextKey, {
        ...entry,
        dialogs,
        preferences: normalizeClaudePreferences(entry.preferences, this.config),
      });
    }
  }
}

function parsePersistedMetadata(raw: string): ContextMetadata[] {
  const value = JSON.parse(raw) as unknown;
  if (!Array.isArray(value)) throw new Error("contexts.json must contain an array");
  if (!value.every((entry) => (
    typeof entry === "object"
    && entry !== null
    && "contextKey" in entry
    && typeof entry.contextKey === "string"
  ))) {
    throw new Error("contexts.json contains an invalid entry");
  }
  return value as ContextMetadata[];
}

function writeJsonAtomically(target: string, contents: string): void {
  const temporaryPath = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${randomUUID()}.tmp`,
  );
  try {
    writeFileSync(temporaryPath, contents, { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, target);
    chmodSync(target, 0o600);
  } catch (error) {
    try {
      unlinkSync(temporaryPath);
    } catch {
      // Best effort: the previous file is still intact.
    }
    throw error;
  }
}

function externalSessionTitle(session: SDKSessionInfo): string {
  const raw = session.customTitle?.trim() || session.summary?.trim() || session.firstPrompt?.trim();
  return raw ? raw.slice(0, 60) : "Сессия Claude Code";
}

function isClaudeModelOption(value: ClaudeModelOption): boolean {
  return Boolean(
    value
    && typeof value.id === "string"
    && typeof value.model === "string"
    && typeof value.displayName === "string"
    && Array.isArray(value.supportedReasoningEfforts)
    && Array.isArray(value.serviceTiers),
  );
}
