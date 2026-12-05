import os from "node:os";

import { query } from "@anthropic-ai/claude-agent-sdk";

import { baseQueryOptions } from "./claude-runtime.js";

/**
 * Lightweight background prompts (dialog titles, reactions): a small Claude
 * model with no tools, no project settings and no saved session.
 */
const DEFAULT_QUICK_MODEL = "haiku";

export async function runQuickPrompt(
  prompt: string,
  options: { timeoutMs?: number } = {},
): Promise<string> {
  const model = process.env.CLAUDY_QUICK_MODEL?.trim() || DEFAULT_QUICK_MODEL;
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), options.timeoutMs ?? 20_000);
  try {
    const run = query({
      prompt,
      options: {
        ...baseQueryOptions(),
        abortController,
        model,
        effort: "low",
        cwd: os.tmpdir(),
        persistSession: false,
        settingSources: [],
        strictMcpConfig: true,
        tools: [],
        maxTurns: 1,
        systemPrompt: "Отвечай строго в запрошенном формате, без пояснений.",
      },
    });
    for await (const message of run) {
      if (message.type !== "result") continue;
      if (message.subtype !== "success" || message.is_error) {
        throw new Error(
          message.subtype === "success" ? message.result : message.errors.join("; ") || message.subtype,
        );
      }
      return message.result;
    }
    throw new Error("Quick model returned no result");
  } catch (error) {
    if (abortController.signal.aborted) throw new Error("Quick model timed out");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
