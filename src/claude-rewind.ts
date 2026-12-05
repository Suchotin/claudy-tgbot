import {
  query,
  type Options,
  type Query,
  type RewindFilesResult,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import { baseQueryOptions, InputQueue } from "./claude-runtime.js";
import type { TurnChanges } from "./claude-session.js";

export type RewindQuery = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;

/**
 * Restores the files Claude edited during a task to their state before it,
 * using Claude Code's file checkpoints. Only edits made with Claude's file
 * tools are tracked; shell commands are not undone. The conversation stays.
 */
export async function rewindTurnFiles(
  changes: Pick<TurnChanges, "threadId" | "workspace" | "messageId">,
  options: { dryRun?: boolean; run?: RewindQuery; timeoutMs?: number } = {},
): Promise<RewindFilesResult> {
  const run = options.run ?? ((params) => query(params));
  const input = new InputQueue<SDKUserMessage>();
  const control = run({
    prompt: input,
    options: {
      ...baseQueryOptions(),
      cwd: changes.workspace,
      resume: changes.threadId,
      enableFileCheckpointing: true,
    },
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      (async () => {
        await control.initializationResult();
        return control.rewindFiles(changes.messageId, options.dryRun ? { dryRun: true } : undefined);
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Claude Code не ответил вовремя")), options.timeoutMs ?? 30_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    input.end();
    control.close();
  }
}
