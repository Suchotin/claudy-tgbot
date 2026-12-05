// Claude Agent SDK session. The module and type names keep the historical
// "Claude" prefix so the Telegram layer and upstream merges stay untouched.
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  getSessionInfo,
  query as sdkQuery,
  type CanUseTool,
  type EffortLevel,
  type Options,
  type PermissionMode,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import {
  createClaudyToolServer,
  isClaudyToolName,
  stripClaudyToolPrefix,
  type DynamicToolHandler,
  type DynamicToolSpec,
} from "./agent-tools.js";
import { baseQueryOptions, InputQueue, userMessage } from "./claude-runtime.js";
import type { ClaudyConfig } from "./config.js";
import {
  defaultClaudePreferences,
  type ClaudePreferences,
} from "./claude-preferences.js";
import { requireWithinAnyDirectory } from "./security.js";

export interface ClaudeSessionCallbacks {
  onTextDelta: (delta: string) => void;
  onToolStart: (toolName: string, toolCallId: string) => void;
  onToolEnd: (toolCallId: string, isError: boolean) => void;
  onAgentEnd: (status: ClaudeTurnCompletionStatus) => void;
  onRequestUserInput?: (params: Record<string, unknown>) => Promise<unknown>;
  onRequestApproval?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  /** Plan mode: Claude finished planning and waits for the user's decision. */
  onRequestPlanApproval?: (plan: string) => Promise<PlanDecision>;
  onSubagentCount?: (count: number) => void;
  onAgentMessageDelta?: (
    messageId: string,
    delta: string,
    fullText: string,
    phase: AgentMessagePhase,
  ) => void;
  onAgentMessageComplete?: (messageId: string, text: string, phase: AgentMessagePhase) => void;
}

export type AgentMessagePhase = "commentary" | "final_answer" | null;

export interface PlanDecision {
  decision: "approve" | "revise" | "cancel";
  feedback?: string;
}

/** What the last finished task changed, for the «↩️ Откатить» button. */
export interface TurnChanges {
  threadId: string;
  workspace: string;
  /** UUID of the task's first user message: the checkpoint to rewind to. */
  messageId: string;
  changedFiles: string[];
}
type ClaudeTurnCompletionStatus = "completed" | "interrupted";

export interface ClaudeSessionInfo {
  threadId: string | null;
  workspace: string;
  pendingInitialContext?: string;
}

interface ClaudeTokenUsageBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface ClaudeThreadTokenUsage {
  total: ClaudeTokenUsageBreakdown;
  last: ClaudeTokenUsageBreakdown;
  modelContextWindow: number | null;
}

export interface ClaudeSessionStatus {
  model?: string;
  serviceTier?: string | null;
  reasoningEffort?: string | null;
  tokenUsage?: ClaudeThreadTokenUsage;
}

export interface CreateOptions {
  workspace?: string;
  deferThreadStart?: boolean;
  resumeThreadId?: string;
  pendingInitialContext?: string;
  dynamicTools?: DynamicToolSpec[];
  dynamicToolHandler?: DynamicToolHandler;
  developerInstructions?: string;
  preferences?: ClaudePreferences;
  /** Title for sessions this service creates (shown in Claude Code / VS Code). */
  title?: string;
}

export type ClaudePromptInput = string | {
  text?: string;
  imagePaths?: string[];
  stagedFileInstructions?: string;
  /** Run this task in plan mode even if the dialog does not use it. */
  planFirst?: boolean;
  /** A Claude Code slash command or skill (`/compact`, `/review …`): sent verbatim. */
  rawCommand?: boolean;
};

/** Injectable for tests. */
export type QueryFunction = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => Query;

export interface SessionDependencies {
  query?: QueryFunction;
  sessionExists?: (sessionId: string) => Promise<boolean>;
}

interface TurnState {
  messageId: string | null;
  stopReason: string | null;
  textItems: Map<number, string>;
  agentText: Map<string, string>;
  streamedMessageIds: Set<string>;
  committedFinal: string[];
  lastFinal: string | null;
  openSubagents: Set<string>;
  changedFiles: Set<string>;
  error: Error | null;
}

const MAX_INLINE_IMAGE_BYTES = 3_750_000;
const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);
const WRITE_TOOLS = ["Write", "Edit", "NotebookEdit"];
const FILE_EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

export class ClaudeSessionService {
  private currentWorkspace: string;
  private currentThreadId: string | null = null;
  private threadActive = false;
  private sessionPersisted: boolean | null = null;
  private processing = false;
  private abortRequested = false;
  private activeQuery: Query | null = null;
  private activeInput: InputQueue<SDKUserMessage> | null = null;
  private activeTurnId: string | null = null;
  private pendingInitialContext: string | undefined;
  private dynamicTools: DynamicToolSpec[] = [];
  private dynamicToolHandler: DynamicToolHandler | undefined;
  private developerInstructions: string | undefined;
  private title: string | undefined;
  private currentModel: string | undefined;
  private currentReasoningEffort: string | null | undefined;
  private currentTokenUsage: ClaudeThreadTokenUsage | undefined;
  private preferences: ClaudePreferences;
  private planThisTurn = false;
  private lastTurn: TurnChanges | null = null;
  private readonly runQuery: QueryFunction;
  private readonly sessionExists: (sessionId: string) => Promise<boolean>;

  private constructor(
    private readonly config: ClaudyConfig,
    dependencies: SessionDependencies = {},
  ) {
    this.currentWorkspace = requireWithinAnyDirectory(config.workspace, this.getApprovedDirectories(), "workspace");
    this.preferences = defaultClaudePreferences(config);
    this.runQuery = dependencies.query ?? ((params) => sdkQuery(params));
    this.sessionExists = dependencies.sessionExists
      ?? (async (sessionId) => Boolean(await getSessionInfo(sessionId).catch(() => undefined)));
  }

  static async create(
    config: ClaudyConfig,
    options?: CreateOptions,
    dependencies?: SessionDependencies,
  ): Promise<ClaudeSessionService> {
    const service = new ClaudeSessionService(config, dependencies);
    service.currentWorkspace = requireWithinAnyDirectory(
      options?.workspace ?? config.workspace,
      service.getApprovedDirectories(),
      "workspace",
    );
    service.pendingInitialContext = options?.pendingInitialContext;
    service.dynamicTools = options?.dynamicTools ?? [];
    service.dynamicToolHandler = options?.dynamicToolHandler;
    service.developerInstructions = options?.developerInstructions;
    service.title = options?.title;
    service.preferences = options?.preferences ?? defaultClaudePreferences(config);
    if (options?.resumeThreadId) {
      await service.resumeThread(options.resumeThreadId);
      return service;
    }
    if (!options?.deferThreadStart) {
      // newThread() resets the pending context, so hand it over explicitly
      // (automation runs depend on it).
      await service.newThread(service.currentWorkspace, options?.pendingInitialContext);
    }
    return service;
  }

  getInfo(): ClaudeSessionInfo {
    return {
      threadId: this.currentThreadId,
      workspace: this.currentWorkspace,
      ...(this.pendingInitialContext ? { pendingInitialContext: this.pendingInitialContext } : {}),
    };
  }

  getStatus(): ClaudeSessionStatus {
    return {
      ...(this.currentModel ? { model: this.currentModel } : {}),
      ...(this.currentReasoningEffort !== undefined
        ? { reasoningEffort: this.currentReasoningEffort }
        : this.preferences.reasoningEffort ? { reasoningEffort: this.preferences.reasoningEffort } : {}),
      ...(this.currentTokenUsage ? { tokenUsage: this.currentTokenUsage } : {}),
    };
  }

  getPreferences(): ClaudePreferences {
    return { ...this.preferences };
  }

  setPreferences(preferences: ClaudePreferences): void {
    this.ensureIdle("change Claude settings");
    this.preferences = { ...preferences };
  }

  /** Context Claude gets with the next message (e.g. «files were rewound»). */
  addPendingNote(note: string): void {
    this.pendingInitialContext = [this.pendingInitialContext, note.trim()].filter(Boolean).join("\n\n");
  }

  /** Files Claude edited in the last finished task and the checkpoint before it. */
  getLastTurnChanges(): TurnChanges | null {
    return this.lastTurn ? { ...this.lastTurn, changedFiles: [...this.lastTurn.changedFiles] } : null;
  }

  isProcessing(): boolean {
    return this.processing;
  }

  hasActiveThread(): boolean {
    return this.threadActive;
  }

  getCurrentWorkspace(): string {
    return this.currentWorkspace;
  }

  /**
   * Claude sessions get their id up front, so the dialog can be recorded
   * before the first turn writes its transcript.
   */
  async ensureThreadId(): Promise<string> {
    if (!this.threadActive) {
      throw new Error("Claude session is not initialized");
    }
    if (!this.currentThreadId) {
      this.currentThreadId = randomUUID();
      this.sessionPersisted = false;
    }
    return this.currentThreadId;
  }

  async prompt(input: ClaudePromptInput, callbacks: ClaudeSessionCallbacks): Promise<void> {
    if (!this.threadActive) {
      throw new Error("Claude session is not initialized");
    }
    if (this.processing) {
      throw new Error("A Claude turn is already in progress");
    }

    this.processing = true;
    this.abortRequested = false;
    const initialContext = this.pendingInitialContext;
    const state: TurnState = {
      messageId: null,
      stopReason: null,
      textItems: new Map(),
      agentText: new Map(),
      streamedMessageIds: new Set(),
      committedFinal: [],
      lastFinal: null,
      openSubagents: new Set(),
      changedFiles: new Set(),
      error: null,
    };
    const raw = typeof input !== "string" && input.rawCommand === true;
    this.planThisTurn = this.preferences.planMode === true
      || (typeof input !== "string" && input.planFirst === true);
    const messageId = randomUUID();

    try {
      const threadId = await this.ensureThreadId();
      const persisted = this.sessionPersisted ?? await this.sessionExists(threadId);
      const content = await this.buildContent(input, initialContext);
      const inputQueue = new InputQueue<SDKUserMessage>();
      inputQueue.push(userMessage(content, messageId));
      this.activeInput = inputQueue;
      this.activeTurnId = randomUUID();

      const activeQuery = this.runQuery({
        prompt: inputQueue,
        options: this.buildOptions(threadId, persisted, callbacks),
      });
      this.activeQuery = activeQuery;
      if (this.abortRequested) await this.interruptActiveTurn();

      for await (const message of activeQuery) {
        this.handleMessage(message, state, callbacks, inputQueue);
      }
      // A slash command does not carry the project context, keep it for the next task.
      if (!raw && this.pendingInitialContext === initialContext) this.pendingInitialContext = undefined;
      this.lastTurn = {
        threadId,
        workspace: this.currentWorkspace,
        messageId,
        changedFiles: [...state.changedFiles],
      };
      if (state.error && !this.abortRequested) throw state.error;
      callbacks.onAgentEnd(this.abortRequested ? "interrupted" : "completed");
    } finally {
      this.activeInput?.end();
      this.activeInput = null;
      this.activeQuery = null;
      this.activeTurnId = null;
      this.processing = false;
      this.abortRequested = false;
    }
  }

  async abort(): Promise<void> {
    if (!this.processing) {
      return;
    }
    this.abortRequested = true;
    await this.interruptActiveTurn();
  }

  /**
   * Adds a message to the running task. Claude folds it into the current turn
   * between tool calls or runs it right after, within the same process.
   */
  async steer(input: ClaudePromptInput): Promise<void> {
    const queue = this.activeInput;
    if (!this.processing || !queue || queue.isClosed()) {
      throw new Error("Нет активной задачи, в которую можно отправить сообщение");
    }
    queue.push(userMessage(await this.buildContent(input, undefined)));
  }

  async newThread(workspace?: string, initialContext?: string): Promise<ClaudeSessionInfo> {
    this.ensureIdle("start a new thread");
    this.currentWorkspace = requireWithinAnyDirectory(
      workspace ?? this.currentWorkspace,
      this.getApprovedDirectories(),
      "workspace",
    );
    this.currentThreadId = null;
    this.sessionPersisted = false;
    this.threadActive = true;
    this.pendingInitialContext = initialContext?.trim() || undefined;
    this.currentModel = undefined;
    this.currentReasoningEffort = undefined;
    this.currentTokenUsage = undefined;
    return this.getInfo();
  }

  async resumeThread(threadId: string, workspace?: string): Promise<ClaudeSessionInfo> {
    this.ensureIdle("resume a thread");
    const effectiveWorkspace = requireWithinAnyDirectory(
      workspace ?? this.currentWorkspace,
      this.getApprovedDirectories(),
      "workspace",
    );
    if (
      threadId === this.currentThreadId
      && this.threadActive
      && effectiveWorkspace === this.currentWorkspace
    ) {
      return this.getInfo();
    }
    if (threadId !== this.currentThreadId) {
      this.currentTokenUsage = undefined;
      this.sessionPersisted = null;
    }
    this.currentWorkspace = effectiveWorkspace;
    this.currentThreadId = threadId;
    this.threadActive = true;
    this.pendingInitialContext = undefined;
    return this.getInfo();
  }

  dispose(): void {
    void this.abort();
    this.activeQuery?.close();
    this.threadActive = false;
    this.currentThreadId = null;
  }

  private buildOptions(
    threadId: string,
    persisted: boolean,
    callbacks: ClaudeSessionCallbacks,
  ): Options {
    const model = this.preferences.model && this.preferences.model !== "default"
      ? this.preferences.model
      : undefined;
    const effort = isEffortLevel(this.preferences.reasoningEffort)
      ? this.preferences.reasoningEffort
      : undefined;
    const additionalDirectories = this.getApprovedDirectories()
      .filter((directory) => directory !== this.currentWorkspace);
    const tools = this.dynamicTools;
    return {
      ...baseQueryOptions(),
      cwd: this.currentWorkspace,
      ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      includePartialMessages: true,
      // Lets «↩️ Откатить» restore files Claude edited during a task.
      enableFileCheckpointing: true,
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        ...(this.developerInstructions ? { append: this.developerInstructions } : {}),
      },
      ...(tools.length > 0
        ? {
            mcpServers: {
              claudy: createClaudyToolServer(tools, this.dynamicToolHandler, {
                threadId: () => this.currentThreadId,
                turnId: () => this.activeTurnId,
              }),
            },
          }
        : {}),
      ...(persisted
        ? { resume: threadId }
        : { sessionId: threadId, ...(this.title ? { title: this.title } : {}) }),
      ...permissionOptions(this.preferences, this.planThisTurn),
      canUseTool: this.buildCanUseTool(callbacks),
    };
  }

  private buildCanUseTool(callbacks: ClaudeSessionCallbacks): CanUseTool {
    return async (toolName, input, options): Promise<PermissionResult> => {
      if (isClaudyToolName(toolName)) {
        return { behavior: "allow", updatedInput: input };
      }
      if (toolName === "AskUserQuestion") {
        return this.askUser(input, callbacks);
      }
      if (toolName === "ExitPlanMode") {
        return this.reviewPlan(input, callbacks);
      }
      const policy = this.preferences.approvalPolicy;
      if (policy === "never" || !callbacks.onRequestApproval) {
        return {
          behavior: "deny",
          message: this.preferences.sandboxMode === "read-only"
            ? "Сейчас включён режим «только чтение»: изменения запрещены."
            : "Это действие требует разрешения, а подтверждения сейчас отключены.",
        };
      }
      const description = describeToolCall(toolName, input);
      const reason = options.decisionReason ?? options.title ?? options.description;
      const response = asRecord(await callbacks.onRequestApproval(
        "item/commandExecution/requestApproval",
        {
          command: description,
          ...(reason ? { reason: `${reason}\n\n${description}` } : {}),
        },
      ));
      const decision = response.decision;
      if (decision === "accept") return { behavior: "allow", updatedInput: input };
      if (decision === "acceptForSession") {
        return {
          behavior: "allow",
          updatedInput: input,
          ...(options.suggestions?.length ? { updatedPermissions: options.suggestions } : {}),
        };
      }
      return { behavior: "deny", message: "Пользователь отклонил это действие." };
    };
  }

  /** Plan mode: show the plan and switch to the working mode once approved. */
  private async reviewPlan(
    input: Record<string, unknown>,
    callbacks: ClaudeSessionCallbacks,
  ): Promise<PermissionResult> {
    const approve = (): PermissionResult => ({
      behavior: "allow",
      updatedInput: input,
      updatedPermissions: [{
        type: "setMode",
        mode: workingPermissionMode(this.preferences),
        destination: "session",
      }],
    });
    if (!callbacks.onRequestPlanApproval) return approve();
    const plan = readString(input, "plan")?.trim() || "Claude не приложил текст плана.";
    const response = await callbacks.onRequestPlanApproval(plan);
    if (response.decision === "approve") return approve();
    if (response.decision === "revise") {
      return {
        behavior: "deny",
        message: `Пользователь просит доработать план, ничего не меняй до нового одобрения: ${response.feedback?.trim() || "без уточнений"}`,
      };
    }
    return { behavior: "deny", message: "Пользователь отменил этот план.", interrupt: true };
  }

  private async askUser(
    input: Record<string, unknown>,
    callbacks: ClaudeSessionCallbacks,
  ): Promise<PermissionResult> {
    if (!callbacks.onRequestUserInput) {
      return { behavior: "deny", message: "Сейчас некому ответить на вопрос. Продолжай без него." };
    }
    const rawQuestions = Array.isArray(input.questions) ? input.questions : [];
    const questions = rawQuestions.map((raw, index) => {
      const question = asRecord(raw);
      return {
        id: String(index),
        header: readString(question, "header") ?? "",
        question: readString(question, "question") ?? "",
        options: Array.isArray(question.options)
          ? question.options.map((option) => ({
              label: readString(asRecord(option), "label") ?? "",
              description: readString(asRecord(option), "description") ?? "",
            }))
          : [],
        isOther: true,
        isSecret: false,
      };
    });
    const response = asRecord(await callbacks.onRequestUserInput({ questions }));
    const answersById = asRecord(response.answers);
    const answers: Record<string, string> = {};
    questions.forEach((question) => {
      const answer = asRecord(answersById[question.id]).answers;
      if (Array.isArray(answer) && answer.length > 0) {
        answers[question.question] = answer.map(String).join(", ");
      }
    });
    return { behavior: "allow", updatedInput: { ...input, answers } };
  }

  private handleMessage(
    message: SDKMessage,
    state: TurnState,
    callbacks: ClaudeSessionCallbacks,
    inputQueue: InputQueue<SDKUserMessage>,
  ): void {
    switch (message.type) {
      case "system":
        if (message.subtype === "init") {
          this.sessionPersisted = true;
          this.currentModel = message.model;
          if (message.effort !== undefined) this.currentReasoningEffort = message.effort;
        } else if (message.subtype === "compact_boundary") {
          // The context was compacted: the old size no longer applies.
          if (this.currentTokenUsage) {
            this.currentTokenUsage = {
              ...this.currentTokenUsage,
              last: { ...this.currentTokenUsage.last, totalTokens: 0, inputTokens: 0, cachedInputTokens: 0 },
            };
          }
        }
        return;
      case "stream_event":
        if (message.parent_tool_use_id === null) this.handleStreamEvent(message.event, state, callbacks);
        return;
      case "assistant":
        if (message.parent_tool_use_id !== null) return;
        this.handleAssistantMessage(message.message, state, callbacks);
        return;
      case "user":
        if (message.parent_tool_use_id !== null) return;
        this.handleToolResults(message.message.content, state, callbacks);
        return;
      case "result":
        this.handleResult(message, state, callbacks);
        // Steered messages already sent stay queued in Claude Code and run
        // before the process exits; nothing new can be added from now on.
        inputQueue.end();
        return;
      default:
        return;
    }
  }

  private handleStreamEvent(
    event: Extract<SDKMessage, { type: "stream_event" }>["event"],
    state: TurnState,
    callbacks: ClaudeSessionCallbacks,
  ): void {
    switch (event.type) {
      case "message_start": {
        state.messageId = event.message.id;
        state.stopReason = null;
        state.textItems.clear();
        state.streamedMessageIds.add(event.message.id);
        const usage = event.message.usage;
        this.recordContextUsage(
          (usage.input_tokens ?? 0)
            + (usage.cache_creation_input_tokens ?? 0)
            + (usage.cache_read_input_tokens ?? 0),
          usage.cache_read_input_tokens ?? 0,
        );
        return;
      }
      case "content_block_start":
        if (event.content_block.type === "text" && state.messageId) {
          const itemId = `${state.messageId}:${event.index}`;
          state.textItems.set(event.index, itemId);
          state.agentText.set(itemId, "");
        }
        return;
      case "content_block_delta": {
        if (event.delta.type !== "text_delta") return;
        const itemId = state.textItems.get(event.index);
        if (!itemId) return;
        const fullText = `${state.agentText.get(itemId) ?? ""}${event.delta.text}`;
        state.agentText.set(itemId, fullText);
        callbacks.onTextDelta(event.delta.text);
        callbacks.onAgentMessageDelta?.(itemId, event.delta.text, fullText, null);
        return;
      }
      case "message_delta":
        state.stopReason = event.delta.stop_reason ?? state.stopReason;
        return;
      case "message_stop":
        for (const itemId of state.textItems.values()) {
          this.completeText(itemId, state.agentText.get(itemId) ?? "", state.stopReason, state, callbacks);
        }
        state.textItems.clear();
        return;
      default:
        return;
    }
  }

  private handleAssistantMessage(
    message: Extract<SDKMessage, { type: "assistant" }>["message"],
    state: TurnState,
    callbacks: ClaudeSessionCallbacks,
  ): void {
    const streamed = state.streamedMessageIds.has(message.id);
    message.content.forEach((block, index) => {
      if (block.type === "tool_use" || block.type === "server_tool_use" || block.type === "mcp_tool_use") {
        const name = block.name;
        const toolInput = asRecord(block.input);
        callbacks.onToolStart(toolLabel(name, toolInput), block.id);
        if (FILE_EDIT_TOOLS.has(name)) {
          const file = readString(toolInput, "file_path") ?? readString(toolInput, "notebook_path");
          if (file) state.changedFiles.add(file);
        }
        if (SUBAGENT_TOOLS.has(name)) {
          state.openSubagents.add(block.id);
          callbacks.onSubagentCount?.(state.openSubagents.size);
        }
      } else if (block.type === "text" && !streamed && block.text.trim()) {
        // Fallback when partial messages are not streamed.
        this.completeText(`${message.id}:${index}`, block.text, message.stop_reason, state, callbacks);
      }
    });
  }

  private handleToolResults(
    content: Extract<SDKMessage, { type: "user" }>["message"]["content"],
    state: TurnState,
    callbacks: ClaudeSessionCallbacks,
  ): void {
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block.type !== "tool_result") continue;
      callbacks.onToolEnd(block.tool_use_id, block.is_error === true);
      if (state.openSubagents.delete(block.tool_use_id)) {
        callbacks.onSubagentCount?.(state.openSubagents.size);
      }
    }
  }

  private handleResult(
    message: Extract<SDKMessage, { type: "result" }>,
    state: TurnState,
    callbacks: ClaudeSessionCallbacks,
  ): void {
    const window = Object.values(message.modelUsage ?? {})
      .map((usage) => usage.contextWindow)
      .find((value) => typeof value === "number" && value > 0);
    if (window && this.currentTokenUsage) this.currentTokenUsage.modelContextWindow = window;
    if (this.currentTokenUsage) {
      const total = this.currentTokenUsage.total;
      total.inputTokens += message.usage.input_tokens ?? 0;
      total.cachedInputTokens += message.usage.cache_read_input_tokens ?? 0;
      total.outputTokens += message.usage.output_tokens ?? 0;
      total.totalTokens = total.inputTokens + total.outputTokens;
    }

    if (state.lastFinal) {
      state.committedFinal.push(state.lastFinal);
      state.lastFinal = null;
    } else if (message.subtype === "success" && !message.is_error && message.result.trim()
      && state.committedFinal.length === 0) {
      // No streamed text reached us: use the result text as the answer.
      callbacks.onAgentMessageComplete?.(`result:${message.uuid}`, message.result, null);
      state.committedFinal.push(message.result);
    }

    if (message.subtype !== "success") {
      state.error = new Error(message.errors.join("; ") || `Claude: ${message.subtype}`);
    } else if (message.is_error) {
      state.error = new Error(message.result || "Claude не смог выполнить задачу");
    }
  }

  private completeText(
    itemId: string,
    text: string,
    stopReason: string | null,
    state: TurnState,
    callbacks: ClaudeSessionCallbacks,
  ): void {
    if (!text.trim()) return;
    if (stopReason === "tool_use") {
      callbacks.onAgentMessageComplete?.(itemId, text, "commentary");
      return;
    }
    // Final text of a turn. Earlier answers of this task (steered follow-up
    // turns) are kept in front so nothing the user asked for is lost.
    state.lastFinal = text;
    const combined = [...state.committedFinal, text].join("\n\n");
    callbacks.onAgentMessageComplete?.(itemId, combined, null);
  }

  private recordContextUsage(contextTokens: number, cachedTokens: number): void {
    const previous = this.currentTokenUsage;
    const last = {
      totalTokens: contextTokens,
      inputTokens: contextTokens,
      cachedInputTokens: cachedTokens,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    };
    this.currentTokenUsage = {
      total: previous?.total ?? { ...last, totalTokens: 0, inputTokens: 0, cachedInputTokens: 0 },
      last,
      modelContextWindow: previous?.modelContextWindow ?? null,
    };
  }

  private async buildContent(
    input: ClaudePromptInput,
    initialContext: string | undefined,
  ): Promise<SDKUserMessage["message"]["content"]> {
    const blocks: Array<Record<string, unknown>> = [];
    const textParts: string[] = [];
    if (typeof input !== "string" && input.rawCommand && input.text) {
      // Claude Code recognises a slash command only at the very start of the prompt.
      return [{ type: "text", text: input.text.trim() }] as unknown as SDKUserMessage["message"]["content"];
    }
    if (initialContext) {
      textParts.push(`<claudy-context>\n${initialContext}\n</claudy-context>`);
    }
    if (typeof input === "string") {
      textParts.push(input);
    } else {
      if (input.stagedFileInstructions) textParts.push(input.stagedFileInstructions);
      if (input.text) textParts.push(input.text);
    }
    const imagePaths = typeof input === "string" ? [] : input.imagePaths ?? [];
    const imageBlocks: Array<Record<string, unknown>> = [];
    for (const imagePath of imagePaths) {
      const block = await imageBlock(imagePath);
      if (block) imageBlocks.push(block);
      else textParts.push(`[Изображение сохранено: ${imagePath} — открой его через Read]`);
    }
    blocks.push(...imageBlocks);
    if (textParts.length > 0) blocks.push({ type: "text", text: textParts.join("\n\n") });
    return blocks as unknown as SDKUserMessage["message"]["content"];
  }

  private async interruptActiveTurn(): Promise<void> {
    const active = this.activeQuery;
    if (!active) return;
    try {
      await active.interrupt();
    } catch (error) {
      console.warn(
        "Failed to interrupt Claude turn:",
        error instanceof Error ? error.message : String(error),
      );
      active.close();
    }
  }

  private ensureIdle(action: string): void {
    if (this.processing) {
      throw new Error(`Нельзя выполнить действие "${action}", пока идёт текущая задача`);
    }
  }

  private getApprovedDirectories(): string[] {
    return this.config.approvedDirectories;
  }
}

/** The permission mode a dialog works in outside of planning. */
export function workingPermissionMode(preferences: ClaudePreferences): PermissionMode {
  switch (preferences.sandboxMode) {
    case "danger-full-access":
      return "bypassPermissions";
    case "read-only":
      return "default";
    default:
      // A classifier approves routine actions and asks through canUseTool otherwise.
      return "auto";
  }
}

function permissionOptions(preferences: ClaudePreferences, plan: boolean): Partial<Options> {
  const mode = workingPermissionMode(preferences);
  return {
    permissionMode: plan ? "plan" : mode,
    // Needed up front so an approved plan can switch to bypassPermissions.
    ...(mode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
    ...(preferences.sandboxMode === "read-only" ? { disallowedTools: WRITE_TOOLS } : {}),
  };
}

async function imageBlock(imagePath: string): Promise<Record<string, unknown> | null> {
  const mediaType = imageMediaType(imagePath);
  if (!mediaType) return null;
  try {
    const info = await stat(imagePath);
    if (info.size > MAX_INLINE_IMAGE_BYTES) return null;
    const data = (await readFile(imagePath)).toString("base64");
    return { type: "image", source: { type: "base64", media_type: mediaType, data } };
  } catch {
    return null;
  }
}

function imageMediaType(imagePath: string): string | undefined {
  const types: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
  };
  return types[path.extname(imagePath).toLowerCase()];
}

export function toolLabel(name: string, input: Record<string, unknown>): string {
  const pick = (key: string): string | undefined => {
    const value = input[key];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  if (name === "Bash") return pick("command") ?? "command";
  if (name === "WebSearch") return `search:${truncate(pick("query") ?? "web search", 60)}`;
  if (name === "WebFetch") return `fetch:${truncate(pick("url") ?? "", 80)}`;
  if (name === "Read" || name === "Write" || name === "Edit" || name === "NotebookEdit") {
    const file = pick("file_path") ?? pick("notebook_path");
    return file ? `${name.toLowerCase()}:${file}` : "file_change";
  }
  if (name === "Grep" || name === "Glob") return `${name.toLowerCase()}:${truncate(pick("pattern") ?? "", 60)}`;
  if (SUBAGENT_TOOLS.has(name)) return `agent:${truncate(pick("description") ?? "subagent", 60)}`;
  if (isClaudyToolName(name)) return stripClaudyToolPrefix(name);
  if (name.startsWith("mcp__")) {
    const [, server = "?", ...tool] = name.split("__");
    return `mcp:${server}/${tool.join("__") || "?"}`;
  }
  return name;
}

function describeToolCall(toolName: string, input: Record<string, unknown>): string {
  const label = toolLabel(toolName, input);
  if (label !== toolName) return `${toolName}: ${label}`;
  const json = JSON.stringify(input);
  return json && json !== "{}" ? `${toolName}: ${truncate(json, 600)}` : toolName;
}

function isEffortLevel(value: unknown): value is EffortLevel {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max";
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  return typeof record[key] === "string" ? record[key] : undefined;
}

function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}
