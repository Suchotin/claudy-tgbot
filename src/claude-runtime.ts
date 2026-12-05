import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";

import {
  query,
  type AccountInfo,
  type ModelInfo,
  type Options,
  type Query,
  type SDKControlGetUsageResponse,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

/** Async iterable that feeds user messages into a running Claude query. */
export class InputQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) throw new Error("Input queue is closed");
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  end(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  isClosed(): boolean {
    return this.closed;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

export function userMessage(content: SDKUserMessage["message"]["content"], uuid?: string): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    ...(uuid ? { uuid: uuid as SDKUserMessage["uuid"] } : {}),
  };
}

/**
 * The SDK ships its own Claude Code binary. CLAUDE_CODE_EXECUTABLE lets the
 * owner point the bot at the system-wide `claude` instead.
 */
export function claudeExecutablePath(): string | undefined {
  const configured = process.env.CLAUDE_CODE_EXECUTABLE?.trim();
  return configured || undefined;
}

export function baseQueryOptions(): Partial<Options> {
  const executable = claudeExecutablePath();
  return {
    ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
    stderr: (data: string) => {
      const trimmed = data.trim();
      if (trimmed) console.warn(`Claude Code: ${truncate(trimmed, 2_000)}`);
    },
  };
}

export interface ClaudeControlSnapshot {
  models: ModelInfo[];
  account: AccountInfo;
  claudeCodeVersion?: string;
}

/**
 * Starts Claude Code without sending a prompt and asks it control questions:
 * available models, account and plan limits. This spends no tokens.
 */
export async function withControlQuery<T>(
  run: (control: Query, snapshot: ClaudeControlSnapshot) => Promise<T>,
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<T> {
  const input = new InputQueue<SDKUserMessage>();
  const control = query({
    prompt: input,
    options: {
      ...baseQueryOptions(),
      cwd: options.cwd ?? os.tmpdir(),
      persistSession: false,
    },
  });
  const timeoutMs = options.timeoutMs ?? 30_000;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      (async () => {
        const init = await control.initializationResult();
        return run(control, {
          models: init.models,
          account: init.account,
          claudeCodeVersion: init.claude_code_version,
        });
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Claude Code не ответил вовремя")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    input.end();
    control.close();
  }
}

export type ClaudeUsage = SDKControlGetUsageResponse;

export async function readClaudeUsage(control: Query): Promise<ClaudeUsage | null> {
  try {
    return await control.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
      skipBehaviors: true,
    });
  } catch {
    return null;
  }
}

export interface ClaudeAuthStatus {
  loggedIn: boolean;
  authMethod?: string;
  apiProvider?: string;
  email?: string;
  subscriptionType?: string;
  orgName?: string;
}

/** Reads `claude auth status --json` from the same binary the SDK runs. */
export async function readClaudeAuthStatus(): Promise<ClaudeAuthStatus> {
  const binary = resolveClaudeBinary();
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(binary, ["auth", "status", "--json"], { timeout: 20_000 }, (error, out) => {
      // `auth status` exits non-zero when logged out but still prints JSON.
      if (out?.trim()) resolve(out);
      else reject(error ?? new Error("claude auth status returned nothing"));
    });
  });
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  return {
    loggedIn: parsed.loggedIn === true,
    ...(typeof parsed.authMethod === "string" ? { authMethod: parsed.authMethod } : {}),
    ...(typeof parsed.apiProvider === "string" ? { apiProvider: parsed.apiProvider } : {}),
    ...(typeof parsed.email === "string" ? { email: parsed.email } : {}),
    ...(typeof parsed.subscriptionType === "string"
      ? { subscriptionType: parsed.subscriptionType }
      : {}),
    ...(typeof parsed.orgName === "string" ? { orgName: parsed.orgName } : {}),
  };
}

export function resolveClaudeBinary(): string {
  const configured = claudeExecutablePath();
  if (configured) return configured;
  const require = createRequire(import.meta.url);
  const platform = `${process.platform}-${process.arch}`;
  for (const variant of [`${platform}`, `${platform}-musl`]) {
    try {
      const candidate = require.resolve(`@anthropic-ai/claude-agent-sdk-${variant}/claude`);
      if (existsSync(candidate)) return candidate;
    } catch {
      // Try the next variant.
    }
  }
  return "claude";
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}
