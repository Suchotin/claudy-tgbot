import path from "node:path";

import { vi } from "vitest";

import type { ClaudyConfig } from "../src/config.js";

const fsState = vi.hoisted(() => ({
  files: new Map<string, string>(),
  directories: new Set<string>(),
}));

const sessionState = vi.hoisted(() => ({
  create: vi.fn(),
}));

vi.mock("node:fs", () => ({
  chmodSync: vi.fn(),
  existsSync: vi.fn((target: string) => fsState.files.has(target) || fsState.directories.has(target)),
  mkdirSync: vi.fn((target: string) => fsState.directories.add(target)),
  readFileSync: vi.fn((target: string) => {
    const value = fsState.files.get(target);
    if (value === undefined) throw new Error(`ENOENT: ${target}`);
    return value;
  }),
  writeFileSync: vi.fn((target: string, value: string) => {
    fsState.files.set(target, value);
    fsState.directories.add(path.dirname(target));
  }),
  renameSync: vi.fn((source: string, target: string) => {
    const value = fsState.files.get(source);
    if (value === undefined) throw new Error(`ENOENT: ${source}`);
    fsState.files.set(target, value);
    fsState.files.delete(source);
  }),
  unlinkSync: vi.fn((target: string) => {
    fsState.files.delete(target);
  }),
}));

vi.mock("../src/claude-session.js", () => ({
  ClaudeSessionService: { create: sessionState.create },
}));

import { SessionRegistry } from "../src/session-registry.js";

const config: ClaudyConfig = {
  telegramBotToken: "bot-token",
  telegramApiRoot: "https://api.telegram.org",
  telegramLocalMode: false,
  telegramAllowedUserIds: [123],
  telegramAllowedUserIdSet: new Set([123]),
  workspace: "/workspace/base",
  approvedDirectories: ["/workspace"],
  maxFileSize: 20 * 1024 * 1024,
  claudeApiKey: "claude-key",
  claudeModel: "gpt-5.6",
  claudeSandboxMode: "workspace-write",
  claudeApprovalPolicy: "never",
  maxParallelClaudeTasks: 2,
};

function createSession(info: {
  threadId: string | null;
  workspace: string;
  pendingInitialContext?: string;
}) {
  let current = { ...info };
  return {
    getInfo: vi.fn(() => ({ ...current })),
    dispose: vi.fn(),
    isProcessing: vi.fn(() => false),
    resumeThread: vi.fn(async (threadId: string, workspace: string) => {
      current = { ...current, threadId, workspace };
      return { ...current };
    }),
    setInfo(next: Partial<typeof current>) {
      current = { ...current, ...next };
    },
  };
}

describe("SessionRegistry", () => {
  beforeEach(() => {
    fsState.files.clear();
    fsState.directories.clear();
    sessionState.create.mockReset();
    sessionState.create.mockImplementation(async (_config: ClaudyConfig, options?: {
      workspace?: string;
      resumeThreadId?: string;
    }) => createSession({
      threadId: options?.resumeThreadId ?? null,
      workspace: options?.workspace ?? config.workspace,
    }));
  });

  it("reuses a session inside one Telegram context", async () => {
    const registry = new SessionRegistry(config);

    expect(await registry.getOrCreate("123")).toBe(await registry.getOrCreate("123"));
    expect(sessionState.create).toHaveBeenCalledTimes(1);
  });

  it("keeps topic contexts independent", async () => {
    const registry = new SessionRegistry(config);

    expect(await registry.getOrCreate("123:1")).not.toBe(await registry.getOrCreate("123:2"));
  });

  it("restores persisted thread metadata without old control settings", async () => {
    const persistPath = path.join(config.workspace, ".claudy-tgbot", "contexts.json");
    fsState.files.set(persistPath, JSON.stringify([{
      contextKey: "123",
      threadId: "thread-a",
      workspace: "/workspace/a",
      model: "gpt-5.6",
      reasoningEffort: "high",
      launchProfileId: "legacy-profile",
      updatedAt: 10,
    }]));

    const registry = new SessionRegistry(config);
    await registry.getOrCreate("123");

    expect(sessionState.create).toHaveBeenCalledWith(config, {
      workspace: "/workspace/a",
      deferThreadStart: undefined,
      resumeThreadId: "thread-a",
      pendingInitialContext: undefined,
      dynamicTools: undefined,
      dynamicToolHandler: undefined,
      developerInstructions: undefined,
      preferences: {
        model: "gpt-5.6",
        sandboxMode: "workspace-write",
        approvalPolicy: "never",
      },
    }, undefined);
  });

  it("persists only the current core context metadata", async () => {
    const registry = new SessionRegistry(config);
    const session = await registry.getOrCreate("123") as ReturnType<typeof createSession>;
    session.setInfo({ threadId: "thread-new" });

    registry.updateMetadata("123", session as never);

    const saved = JSON.parse(fsState.files.get(
      path.join(config.workspace, ".claudy-tgbot", "contexts.json"),
    ) ?? "[]") as Array<Record<string, unknown>>;
    expect(saved[0]).toMatchObject({
      contextKey: "123",
      threadId: "thread-new",
    });
    expect(saved[0]).not.toHaveProperty("launchProfileId");
    expect(saved[0]).not.toHaveProperty("model");
    expect(saved[0]).not.toHaveProperty("reasoningEffort");
    expect(fsState.files.get(
      path.join(config.workspace, ".claudy-tgbot", "contexts.json.bak"),
    )).toBeDefined();
  });

  it("restores context metadata from backup when the main file is corrupted", async () => {
    const persistPath = path.join(config.workspace, ".claudy-tgbot", "contexts.json");
    fsState.files.set(persistPath, "{broken");
    fsState.files.set(`${persistPath}.bak`, JSON.stringify([{
      contextKey: "123",
      threadId: "thread-backup",
      workspace: "/workspace/a",
      updatedAt: 10,
    }]));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    const registry = new SessionRegistry(config);
    await registry.getOrCreate("123");

    expect(sessionState.create).toHaveBeenCalledWith(config, expect.objectContaining({
      resumeThreadId: "thread-backup",
      workspace: "/workspace/a",
    }), undefined);
    expect(warning).toHaveBeenCalledWith("Context metadata restored from backup");
    warning.mockRestore();
  });

  it("persists a one-time project context without assigning the dialog to a project", async () => {
    const registry = new SessionRegistry(config);
    const session = await registry.getOrCreate("123") as ReturnType<typeof createSession>;
    session.setInfo({
      threadId: null,
      pendingInitialContext: "project_id: claudy-tgbot",
    });

    registry.updateMetadata("123", session as never);

    const saved = JSON.parse(fsState.files.get(
      path.join(config.workspace, ".claudy-tgbot", "contexts.json"),
    ) ?? "[]") as Array<Record<string, unknown>>;
    expect(saved[0]).toMatchObject({
      contextKey: "123",
      threadId: null,
      pendingInitialContext: "project_id: claudy-tgbot",
    });
    expect(saved[0]).not.toHaveProperty("projectId");
  });

  it("offers Claude Code sessions from VS Code inside approved folders and adopts them", async () => {
    const session = (sessionId: string, cwd: string, extra: Record<string, unknown> = {}) => ({
      sessionId,
      cwd,
      summary: `Сессия ${sessionId}`,
      lastModified: 2_000,
      createdAt: 1_000,
      ...extra,
    });
    const external = session("11111111-1111-4111-8111-111111111111", "/workspace/app", { customTitle: "Рефакторинг API" });
    const claude = {
      listModels: vi.fn(),
      renameSession: vi.fn(),
      getSessionInfo: vi.fn(async (id: string) => (id === external.sessionId ? external : undefined)),
      listRecentSessions: vi.fn(async () => [
        external,
        session("22222222-2222-4222-8222-222222222222", "/home/other"),
        session("33333333-3333-4333-8333-333333333333", "/workspace/app", { customTitle: "Автоматизация: бэкап" }),
        session("44444444-4444-4444-8444-444444444444", "/workspace/app", { archived: true }),
      ]),
    };
    const registry = new SessionRegistry(config, { claude });

    const dialogs = await registry.listDialogs("123");
    expect(dialogs).toEqual([expect.objectContaining({
      threadId: external.sessionId,
      title: "Рефакторинг API",
      workspace: "/workspace/app",
      external: true,
      current: false,
    })]);

    await registry.switchDialog("123", external.sessionId);

    const opened = await (sessionState.create.mock.results.at(-1)?.value as Promise<ReturnType<typeof createSession>>);
    expect(opened.resumeThread).toHaveBeenCalledWith(external.sessionId, "/workspace/app");
    expect(registry.findContextByThreadId(external.sessionId)).toEqual({ contextKey: "123" });
    await expect(registry.switchDialog("123", "22222222-2222-4222-8222-222222222222"))
      .rejects.toThrow("Диалог не найден");
  });
});
