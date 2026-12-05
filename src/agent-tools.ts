import { randomUUID } from "node:crypto";

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

/**
 * Bot-side tools (projects, automations, Telegram channels, …) are described
 * with plain JSON Schema and exposed to Claude through an in-process MCP server.
 * Claude sees them as `mcp__claudy__<name>`; handlers receive the bare name.
 */
export const CLAUDY_MCP_SERVER_NAME = "claudy";
export const CLAUDY_MCP_TOOL_PREFIX = `mcp__${CLAUDY_MCP_SERVER_NAME}__`;

/** Prepended to developer instructions: they name tools without the MCP prefix. */
export const CLAUDY_TOOLS_NOTE = [
  "Ты — Клоди, личный агент владельца, который работает на его сервере и общается через Telegram.",
  `Инструменты Клоди подключены как MCP-сервер «${CLAUDY_MCP_SERVER_NAME}»: инструкции ниже называют их коротко (например, project), а вызываются они как ${"`"}mcp__${CLAUDY_MCP_SERVER_NAME}__<имя>${"`"}.`,
  "Меняй файлы инструментами Edit/Write, а не через sed, echo или printf в Bash: только такие правки пользователь может откатить кнопкой «↩️ Откатить изменения».",
  "Чтобы прислать пользователю файл в Telegram, дай на него Markdown-ссылку с полным путём: [отчёт.pdf](/полный/путь/отчёт.pdf) — бот отправит этот файл следом за ответом. Ссылки на папки и на строки кода (file.ts#L42) файлов не присылают. Файлы, которые не нужно присылать, упоминай как `путь`, без ссылки.",
].join("\n");

export interface DynamicToolSpec {
  type: "function";
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  deferLoading?: boolean;
}

export interface DynamicToolCallParams {
  /** Claude session id of the conversation that called the tool. */
  threadId: string;
  turnId: string;
  callId: string;
  namespace: string | null;
  tool: string;
  arguments: unknown;
}

export interface DynamicToolCallResult {
  success: boolean;
  text: string;
}

export type DynamicToolHandler = (
  params: DynamicToolCallParams,
) => Promise<DynamicToolCallResult>;

export interface ToolCallContext {
  threadId: () => string | null;
  turnId: () => string | null;
}

/**
 * Builds a fresh MCP server instance for one Claude query. An MCP server can
 * be connected to a single transport, so every query gets its own instance.
 */
export function createClaudyToolServer(
  tools: DynamicToolSpec[],
  handler: DynamicToolHandler | undefined,
  context: ToolCallContext,
): McpSdkServerConfigWithInstance {
  const server = new McpServer(
    { name: CLAUDY_MCP_SERVER_NAME, version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: normalizeInputSchema(tool.inputSchema),
      // Keep bot tools visible to the model instead of hiding them behind tool search.
      ...(tool.deferLoading ? {} : { _meta: { "anthropic/alwaysLoad": true } }),
    })),
  }));

  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    if (!byName.has(name) || !handler) {
      return errorResult("Инструмент недоступен");
    }
    const meta = request.params._meta as Record<string, unknown> | undefined;
    const toolUseId = typeof meta?.["claudecode/toolUseId"] === "string"
      ? meta["claudecode/toolUseId"]
      : randomUUID();
    try {
      const result = await handler({
        threadId: context.threadId() ?? "",
        turnId: context.turnId() ?? "",
        callId: toolUseId,
        namespace: null,
        tool: name,
        arguments: request.params.arguments ?? {},
      });
      return {
        content: [{ type: "text" as const, text: result.text }],
        ...(result.success ? {} : { isError: true }),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorResult(JSON.stringify({ success: false, error: message }));
    }
  });

  return { type: "sdk", name: CLAUDY_MCP_SERVER_NAME, instance: server };
}

export function isClaudyToolName(toolName: string): boolean {
  return toolName.startsWith(CLAUDY_MCP_TOOL_PREFIX);
}

export function stripClaudyToolPrefix(toolName: string): string {
  return isClaudyToolName(toolName) ? toolName.slice(CLAUDY_MCP_TOOL_PREFIX.length) : toolName;
}

function normalizeInputSchema(schema: Record<string, unknown>): Record<string, unknown> & { type: "object" } {
  return { ...schema, type: "object" };
}

function errorResult(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}
