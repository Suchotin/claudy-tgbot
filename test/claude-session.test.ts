import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  CanUseTool,
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { vi } from "vitest";

import {
  ClaudeSessionService,
  type ClaudeSessionCallbacks,
  type QueryFunction,
} from "../src/claude-session.js";
import type { ClaudyConfig } from "../src/config.js";

const config: ClaudyConfig = {
  telegramBotToken: "token",
  telegramApiRoot: "https://api.telegram.org",
  telegramLocalMode: false,
  telegramAllowedUserIds: [1],
  telegramAllowedUserIdSet: new Set([1]),
  telegramOwnerUserId: 1,
  workspace: "/workspace",
  approvedDirectories: ["/workspace"],
  maxFileSize: 1,
  automationTimezone: "Europe/Moscow",
  automationMinIntervalMinutes: 15,
  maxActiveAutomations: 20,
  maxParallelAutomations: 2,
  openRouterVideoToolApiUrl: "https://openrouter.ai/api/v1",
  videoAnalysisModel: "test",
  videoAnalysisPublicRoot: "/tmp",
  videoAnalysisPublicBaseUrl: "https://example.com",
  videoAnalysisAuditPath: "/tmp/video.jsonl",
  mediaTranscriptionAuditPath: "/tmp/media.jsonl",
  claudeSandboxMode: "workspace-write",
  claudeApprovalPolicy: "on-request",
  maxParallelClaudeTasks: 2,
};

interface ScriptContext {
  options: Options;
  /** Next user message sent into the query (the first one is the prompt). */
  nextInput: () => Promise<SDKUserMessage | undefined>;
  interrupted: () => boolean;
}

type Script = (context: ScriptContext) => AsyncGenerator<SDKMessage>;

class FakeQuery {
  readonly calls: Array<{ options: Options; inputs: SDKUserMessage[] }> = [];
  readonly interrupt = vi.fn();
  readonly close = vi.fn();
  private readonly scripts: Script[] = [];

  enqueue(...scripts: Script[]): this {
    this.scripts.push(...scripts);
    return this;
  }

  readonly fn: QueryFunction = ({ prompt, options }) => {
    const script = this.scripts.shift();
    if (!script) throw new Error("No scripted query");
    const call = { options, inputs: [] as SDKUserMessage[] };
    this.calls.push(call);
    const iterator = prompt[Symbol.asyncIterator]();
    let interrupted = false;
    const interrupt = this.interrupt;
    interrupt.mockImplementation(async () => {
      interrupted = true;
    });
    const nextInput = async () => {
      const next = await iterator.next();
      if (next.done) return undefined;
      call.inputs.push(next.value);
      return next.value;
    };
    const generator = (async function* () {
      await nextInput();
      yield* script({ options, nextInput, interrupted: () => interrupted });
    })();
    return Object.assign(generator, {
      interrupt,
      close: this.close,
    }) as unknown as Query;
  };
}

function init(sessionId = "session-1", model = "claude-opus-5-5"): SDKMessage {
  return { type: "system", subtype: "init", session_id: sessionId, model, permissionMode: "auto" } as never;
}

function* streamText(messageId: string, chunks: string[], stopReason: string): Generator<SDKMessage> {
  const event = (value: Record<string, unknown>) => ({
    type: "stream_event",
    parent_tool_use_id: null,
    event: value,
  }) as never;
  yield event({
    type: "message_start",
    message: {
      id: messageId,
      usage: { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 4_000 },
    },
  });
  yield event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  for (const text of chunks) {
    yield event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
  }
  yield event({ type: "message_delta", delta: { stop_reason: stopReason }, usage: {} });
  yield event({ type: "message_stop" });
}

function toolUse(messageId: string, id: string, name: string, input: Record<string, unknown>): SDKMessage {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    message: { id: messageId, content: [{ type: "tool_use", id, name, input }], stop_reason: null },
  } as never;
}

function toolResult(id: string, isError = false): SDKMessage {
  return {
    type: "user",
    parent_tool_use_id: null,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError }] },
  } as never;
}

function result(text: string, extra: Record<string, unknown> = {}): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    uuid: "result-uuid",
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 },
    modelUsage: { "claude-opus-5-5": { contextWindow: 1_000_000 } },
    ...extra,
  } as never;
}

function callbacks(overrides: Partial<ClaudeSessionCallbacks> = {}): ClaudeSessionCallbacks {
  return {
    onTextDelta: vi.fn(),
    onToolStart: vi.fn(),
    onToolEnd: vi.fn(),
    onAgentEnd: vi.fn(),
    onAgentMessageDelta: vi.fn(),
    onAgentMessageComplete: vi.fn(),
    ...overrides,
  };
}

function textOf(message: SDKUserMessage | undefined): string {
  const content = message?.message.content;
  if (!Array.isArray(content)) return String(content ?? "");
  return content
    .filter((block) => block.type === "text")
    .map((block) => (block as { text: string }).text)
    .join("\n");
}

async function createSession(
  fake: FakeQuery,
  options: Parameters<typeof ClaudeSessionService.create>[1] = {},
  sessionExists = vi.fn().mockResolvedValue(false),
) {
  return ClaudeSessionService.create(config, options, { query: fake.fn, sessionExists });
}

describe("ClaudeSessionService with Claude Agent SDK", () => {
  it("keeps new sessions lazy until the first prompt, then assigns a session id up front", async () => {
    const fake = new FakeQuery();
    const session = await createSession(fake);

    expect(session.getInfo()).toEqual({ threadId: null, workspace: "/workspace" });
    const threadId = await session.ensureThreadId();
    expect(threadId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(await session.ensureThreadId()).toBe(threadId);
    expect(fake.calls).toHaveLength(0);
  });

  it("streams text, reports tools and completes the turn", async () => {
    const fake = new FakeQuery().enqueue(async function* () {
      yield init();
      yield* streamText("msg-1", ["Смотрю ", "файлы"], "tool_use");
      yield toolUse("msg-1", "tool-1", "Bash", { command: "ls -la" });
      yield toolResult("tool-1");
      yield* streamText("msg-2", ["Готово: ", "всё на месте"], "end_turn");
      yield result("Готово: всё на месте");
    });
    const session = await createSession(fake);
    const cb = callbacks();

    await session.prompt("Проверь папку", cb);

    const call = fake.calls[0]!;
    expect(call.options).toMatchObject({
      cwd: "/workspace",
      includePartialMessages: true,
      permissionMode: "auto",
      systemPrompt: { type: "preset", preset: "claude_code" },
    });
    expect(call.options.sessionId).toBe(session.getInfo().threadId);
    expect(call.options.resume).toBeUndefined();
    expect(textOf(call.inputs[0])).toBe("Проверь папку");
    expect(cb.onTextDelta).toHaveBeenCalledWith("Смотрю ");
    expect(cb.onAgentMessageDelta).toHaveBeenCalledWith("msg-1:0", "файлы", "Смотрю файлы", null);
    expect(cb.onAgentMessageComplete).toHaveBeenCalledWith("msg-1:0", "Смотрю файлы", "commentary");
    expect(cb.onAgentMessageComplete).toHaveBeenCalledWith("msg-2:0", "Готово: всё на месте", null);
    expect(cb.onToolStart).toHaveBeenCalledWith("ls -la", "tool-1");
    expect(cb.onToolEnd).toHaveBeenCalledWith("tool-1", false);
    expect(cb.onAgentEnd).toHaveBeenCalledWith("completed");
    expect(session.isProcessing()).toBe(false);
    expect(session.getStatus()).toMatchObject({
      model: "claude-opus-5-5",
      tokenUsage: { last: { totalTokens: 5_000 }, modelContextWindow: 1_000_000 },
    });
  });

  it("resumes the session on later turns and for restored dialogs", async () => {
    const fake = new FakeQuery().enqueue(
      async function* () {
        yield init();
        yield result("one");
      },
      async function* () {
        yield init();
        yield result("two");
      },
      async function* () {
        yield init("restored");
        yield result("three");
      },
    );
    const session = await createSession(fake);

    await session.prompt("first", callbacks());
    const threadId = session.getInfo().threadId;
    await session.prompt("second", callbacks());
    expect(fake.calls[1]!.options.resume).toBe(threadId);
    expect(fake.calls[1]!.options.sessionId).toBeUndefined();

    const restored = await createSession(
      fake,
      { resumeThreadId: "restored", workspace: "/workspace" },
      vi.fn().mockResolvedValue(true),
    );
    await restored.prompt("third", callbacks());
    expect(fake.calls[2]!.options.resume).toBe("restored");
  });

  it("serves bot tools through an in-process MCP server and injects project context once", async () => {
    const handler = vi.fn().mockResolvedValue({ success: true, text: "{\"ok\":true}" });
    let toolResponse: unknown;
    const fake = new FakeQuery().enqueue(
      async function* ({ options }) {
        yield init();
        const server = (options.mcpServers?.claudy as { instance: { server: { _requestHandlers: Map<string, (request: unknown, extra: unknown) => Promise<unknown>> } } }).instance.server;
        const list = await server._requestHandlers.get(ListToolsRequestSchema.shape.method.value)!(
          { method: "tools/list", params: {} },
          {},
        );
        expect(list).toMatchObject({
          tools: [{ name: "project_memory", inputSchema: { type: "object" }, _meta: { "anthropic/alwaysLoad": true } }],
        });
        toolResponse = await server._requestHandlers.get(CallToolRequestSchema.shape.method.value)!(
          {
            method: "tools/call",
            params: { name: "project_memory", arguments: { action: "read" }, _meta: { "claudecode/toolUseId": "toolu_1" } },
          },
          {},
        );
        yield result("ok");
      },
      async function* () {
        yield init();
        yield result("ok");
      },
    );
    const session = await createSession(fake, {
      pendingInitialContext: "Проект: Клоди",
      developerInstructions: "Будь Клоди",
      dynamicTools: [{
        type: "function",
        name: "project_memory",
        description: "Память проекта",
        inputSchema: { type: "object", properties: { action: { type: "string" } } },
      }],
      dynamicToolHandler: handler,
    });

    await session.prompt("Что в памяти?", callbacks());
    await session.prompt("Ещё раз", callbacks());

    expect(fake.calls[0]!.options.systemPrompt).toMatchObject({ append: "Будь Клоди" });
    expect(textOf(fake.calls[0]!.inputs[0])).toContain("<claudy-context>\nПроект: Клоди");
    expect(textOf(fake.calls[1]!.inputs[0])).not.toContain("claudy-context");
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({
      tool: "project_memory",
      arguments: { action: "read" },
      callId: "toolu_1",
      threadId: session.getInfo().threadId,
    }));
    expect(toolResponse).toEqual({ content: [{ type: "text", text: "{\"ok\":true}" }] });
    expect(session.getInfo().pendingInitialContext).toBeUndefined();
  });

  it("interrupts the active turn and reports it as interrupted", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = new FakeQuery().enqueue(async function* ({ interrupted }) {
      yield init();
      await gate;
      yield {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: [interrupted() ? "aborted" : "unexpected"],
        uuid: "r",
        usage: {},
        modelUsage: {},
      } as never;
    });
    const session = await createSession(fake);
    const cb = callbacks();

    const running = session.prompt("Долгая задача", cb);
    await vi.waitFor(() => expect(session.isProcessing()).toBe(true));
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    await session.abort();
    release();
    await running;

    expect(fake.interrupt).toHaveBeenCalledOnce();
    expect(cb.onAgentEnd).toHaveBeenCalledWith("interrupted");
  });

  it("steers messages into the running task and keeps earlier answers", async () => {
    const fake = new FakeQuery().enqueue(async function* ({ nextInput }) {
      yield init();
      yield* streamText("msg-1", ["Первый ответ"], "end_turn");
      const steered = await nextInput();
      yield result("Первый ответ");
      yield init();
      yield* streamText("msg-2", [`Учёл: ${textOf(steered)}`], "end_turn");
      yield result("Учёл");
    });
    const session = await createSession(fake);
    const cb = callbacks();

    const running = session.prompt("Сделай", cb);
    await vi.waitFor(() => expect(cb.onAgentMessageComplete).toHaveBeenCalled());
    await session.steer({ text: "добавь тесты" });
    await running;

    expect(cb.onAgentMessageComplete).toHaveBeenLastCalledWith(
      "msg-2:0",
      "Первый ответ\n\nУчёл: добавь тесты",
      null,
    );
    await expect(session.steer("поздно")).rejects.toThrow("Нет активной задачи");
  });

  it("maps per-dialog model, effort and access levels to Claude options", async () => {
    const fake = new FakeQuery().enqueue(
      async function* () {
        yield init();
        yield result("ok");
      },
      async function* () {
        yield init();
        yield result("ok");
      },
      async function* () {
        yield init();
        yield result("ok");
      },
    );
    const session = await createSession(fake);

    session.setPreferences({
      model: "opus",
      reasoningEffort: "xhigh",
      sandboxMode: "danger-full-access",
      approvalPolicy: "never",
    });
    await session.prompt("1", callbacks());
    expect(fake.calls[0]!.options).toMatchObject({
      model: "opus",
      effort: "xhigh",
      enableFileCheckpointing: true,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    });

    session.setPreferences({ model: "default", sandboxMode: "read-only", approvalPolicy: "never" });
    await session.prompt("2", callbacks());
    expect(fake.calls[1]!.options.model).toBeUndefined();
    expect(fake.calls[1]!.options).toMatchObject({
      permissionMode: "default",
      disallowedTools: ["Write", "Edit", "NotebookEdit"],
    });

    session.setPreferences({ reasoningEffort: "ultra", sandboxMode: "workspace-write", approvalPolicy: "on-request" });
    await session.prompt("3", callbacks());
    expect(fake.calls[2]!.options.effort).toBeUndefined();
    expect(fake.calls[2]!.options.permissionMode).toBe("auto");
  });

  it("routes questions and approvals to the Telegram callbacks", async () => {
    let canUseTool!: CanUseTool;
    const decisions: unknown[] = [];
    const fake = new FakeQuery().enqueue(async function* ({ options }) {
      canUseTool = options.canUseTool!;
      yield init();
      const signal = new AbortController().signal;
      decisions.push(await canUseTool("AskUserQuestion", {
        questions: [{
          question: "Какую базу взять?",
          header: "База",
          options: [{ label: "SQLite", description: "Файл" }, { label: "Postgres", description: "Сервер" }],
          multiSelect: false,
        }],
      }, { signal, toolUseID: "q1", requestId: "r1" }));
      decisions.push(await canUseTool("Bash", { command: "rm -rf build" }, {
        signal,
        toolUseID: "b1",
        requestId: "r2",
        decisionReason: "Удаление файлов",
        suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "rm -rf build" }], behavior: "allow", destination: "session" }],
      }));
      decisions.push(await canUseTool("Bash", { command: "curl evil" }, { signal, toolUseID: "b2", requestId: "r3" }));
      decisions.push(await canUseTool("mcp__claudy__project", { action: "list" }, { signal, toolUseID: "c1", requestId: "r4" }));
      yield result("ok");
    });
    const onRequestUserInput = vi.fn().mockResolvedValue({ answers: { "0": { answers: ["SQLite"] } } });
    const onRequestApproval = vi.fn()
      .mockResolvedValueOnce({ decision: "acceptForSession" })
      .mockResolvedValueOnce({ decision: "decline" });
    const session = await createSession(fake);

    await session.prompt("Сделай базу", callbacks({ onRequestUserInput, onRequestApproval }));

    expect(onRequestUserInput).toHaveBeenCalledWith({
      questions: [expect.objectContaining({
        id: "0",
        header: "База",
        question: "Какую базу взять?",
        options: [{ label: "SQLite", description: "Файл" }, { label: "Postgres", description: "Сервер" }],
        isOther: true,
      })],
    });
    expect(decisions[0]).toMatchObject({
      behavior: "allow",
      updatedInput: { answers: { "Какую базу взять?": "SQLite" } },
    });
    expect(onRequestApproval).toHaveBeenCalledWith("item/commandExecution/requestApproval", {
      command: "Bash: rm -rf build",
      reason: "Удаление файлов\n\nBash: rm -rf build",
    });
    expect(decisions[1]).toMatchObject({
      behavior: "allow",
      updatedPermissions: [expect.objectContaining({ destination: "session" })],
    });
    expect(decisions[2]).toMatchObject({ behavior: "deny" });
    expect(decisions[3]).toMatchObject({ behavior: "allow" });
  });

  it("denies permission prompts when approvals are disabled or nobody can answer", async () => {
    let canUseTool!: CanUseTool;
    const fake = new FakeQuery().enqueue(async function* ({ options }) {
      canUseTool = options.canUseTool!;
      yield init();
      yield result("ok");
    });
    const session = await createSession(fake);
    session.setPreferences({ sandboxMode: "read-only", approvalPolicy: "never" });

    await session.prompt("Посмотри", callbacks());
    const signal = new AbortController().signal;

    await expect(canUseTool("Write", { file_path: "/workspace/a" }, { signal, toolUseID: "w", requestId: "r" }))
      .resolves.toMatchObject({ behavior: "deny", message: expect.stringContaining("только чтение") });
    await expect(canUseTool("AskUserQuestion", { questions: [] }, { signal, toolUseID: "q", requestId: "r" }))
      .resolves.toMatchObject({ behavior: "deny" });
  });

  it("counts subagents while they run", async () => {
    const fake = new FakeQuery().enqueue(async function* () {
      yield init();
      yield toolUse("msg-1", "agent-1", "Agent", { description: "Изучить тесты", prompt: "..." });
      yield { type: "assistant", parent_tool_use_id: "agent-1", message: { id: "sub", content: [{ type: "text", text: "внутри" }] } } as never;
      yield toolResult("agent-1");
      yield result("ok");
    });
    const onSubagentCount = vi.fn();
    const cb = callbacks({ onSubagentCount });
    const session = await createSession(fake);

    await session.prompt("Разберись", cb);

    expect(onSubagentCount.mock.calls).toEqual([[1], [0]]);
    expect(cb.onToolStart).toHaveBeenCalledWith("agent:Изучить тесты", "agent-1");
    expect(cb.onAgentMessageComplete).not.toHaveBeenCalledWith(expect.anything(), "внутри", expect.anything());
  });

  it("uses the result text when no text was streamed", async () => {
    const fake = new FakeQuery().enqueue(async function* () {
      yield init();
      yield result("Итог без стрима");
    });
    const cb = callbacks();
    const session = await createSession(fake);

    await session.prompt("?", cb);

    expect(cb.onAgentMessageComplete).toHaveBeenCalledWith("result:result-uuid", "Итог без стрима", null);
  });

  it("sends images inline and staged files as text", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "claudy-session-"));
    const image = path.join(directory, "photo.png");
    await writeFile(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const fake = new FakeQuery().enqueue(async function* () {
      yield init();
      yield result("ok");
    });
    const session = await createSession(fake);

    try {
      await session.prompt({
        text: "Что на фото?",
        stagedFileInstructions: "Файлы лежат в /workspace/in",
        imagePaths: [image, path.join(directory, "missing.png")],
      }, callbacks());
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    const content = fake.calls[0]!.inputs[0]!.message.content as Array<Record<string, unknown>>;
    expect(content[0]).toMatchObject({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "iVBORw==" },
    });
    expect(textOf(fake.calls[0]!.inputs[0])).toContain("Файлы лежат в /workspace/in\n\nЧто на фото?");
    expect(textOf(fake.calls[0]!.inputs[0])).toContain("missing.png — открой его через Read");
  });

  it("rejects failed turns and clears processing state", async () => {
    const fake = new FakeQuery().enqueue(async function* () {
      yield init();
      yield result("You've hit your limit · resets 7pm", { is_error: true });
    });
    const cb = callbacks();
    const session = await createSession(fake);

    await expect(session.prompt("?", cb)).rejects.toThrow("You've hit your limit");
    expect(session.isProcessing()).toBe(false);
    expect(cb.onAgentEnd).not.toHaveBeenCalled();
  });

  it("plans first and switches to the working mode once the plan is approved", async () => {
    let canUseTool!: CanUseTool;
    const decisions: unknown[] = [];
    const fake = new FakeQuery().enqueue(async function* ({ options }) {
      canUseTool = options.canUseTool!;
      yield init();
      const signal = new AbortController().signal;
      decisions.push(await canUseTool("ExitPlanMode", { plan: "1. Сделать" }, { signal, toolUseID: "p1", requestId: "r1" }));
      decisions.push(await canUseTool("ExitPlanMode", { plan: "2. Сделать лучше" }, { signal, toolUseID: "p2", requestId: "r2" }));
      decisions.push(await canUseTool("ExitPlanMode", { plan: "3. Отменить" }, { signal, toolUseID: "p3", requestId: "r3" }));
      yield result("ok");
    });
    const onRequestPlanApproval = vi.fn()
      .mockResolvedValueOnce({ decision: "revise", feedback: "без удаления файлов" })
      .mockResolvedValueOnce({ decision: "approve" })
      .mockResolvedValueOnce({ decision: "cancel" });
    const session = await createSession(fake);
    session.setPreferences({ planMode: true, sandboxMode: "danger-full-access", approvalPolicy: "never" });

    await session.prompt("Почисти проект", callbacks({ onRequestPlanApproval }));

    expect(fake.calls[0]!.options).toMatchObject({ permissionMode: "plan", allowDangerouslySkipPermissions: true });
    expect(onRequestPlanApproval).toHaveBeenNthCalledWith(1, "1. Сделать");
    expect(decisions[0]).toMatchObject({ behavior: "deny", message: expect.stringContaining("без удаления файлов") });
    expect(decisions[1]).toMatchObject({
      behavior: "allow",
      updatedPermissions: [{ type: "setMode", mode: "bypassPermissions", destination: "session" }],
    });
    expect(decisions[2]).toMatchObject({ behavior: "deny", interrupt: true });
  });

  it("runs one task in plan mode on request", async () => {
    const fake = new FakeQuery().enqueue(async function* () {
      yield init();
      yield result("ok");
    });
    const session = await createSession(fake);

    await session.prompt({ text: "Перепиши модуль", planFirst: true }, callbacks());

    expect(fake.calls[0]!.options.permissionMode).toBe("plan");
  });

  it("sends Claude Code commands verbatim and keeps the pending context for later", async () => {
    const fake = new FakeQuery().enqueue(
      async function* () {
        yield init();
        yield result("");
      },
      async function* () {
        yield init();
        yield result("ok");
      },
    );
    const session = await createSession(fake, { pendingInitialContext: "Проект: Клоди" });

    await session.prompt({ text: "/compact коротко", rawCommand: true, stagedFileInstructions: "out: /tmp" }, callbacks());
    await session.prompt("Дальше", callbacks());

    expect(fake.calls[0]!.inputs[0]!.message.content).toEqual([{ type: "text", text: "/compact коротко" }]);
    expect(textOf(fake.calls[1]!.inputs[0])).toContain("Проект: Клоди");
  });

  it("remembers the files a task edited and the checkpoint before it", async () => {
    const fake = new FakeQuery().enqueue(async function* () {
      yield init();
      yield toolUse("msg-1", "e1", "Edit", { file_path: "/workspace/a.ts", old_string: "a", new_string: "b" });
      yield toolResult("e1");
      yield toolUse("msg-1", "w1", "Write", { file_path: "/workspace/b.md", content: "x" });
      yield toolResult("w1");
      yield toolUse("msg-1", "b1", "Bash", { command: "ls" });
      yield toolResult("b1");
      yield result("ok");
    });
    const session = await createSession(fake);

    await session.prompt("Поправь", callbacks());
    session.addPendingNote("Файлы откатили");

    const changes = session.getLastTurnChanges();
    expect(changes).toMatchObject({
      threadId: session.getInfo().threadId,
      workspace: "/workspace",
      changedFiles: ["/workspace/a.ts", "/workspace/b.md"],
    });
    expect(changes?.messageId).toBe(fake.calls[0]!.inputs[0]!.uuid);
    expect(session.getInfo().pendingInitialContext).toBe("Файлы откатили");
  });
});
