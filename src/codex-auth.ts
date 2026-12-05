// Claude Code authentication state. The login is shared with the `claude` CLI
// and the VS Code extension on this machine, so the bot only reads it.
import { readClaudeAuthStatus, type ClaudeAuthStatus } from "./claude-runtime.js";

export interface CodexAccount {
  type: string;
  email?: string | null;
  planType?: string | null;
}

export interface CodexAuthState {
  account: CodexAccount | null;
  requiresOpenaiAuth: boolean;
  ready: boolean;
  managedByApiKey: boolean;
}

export interface CodexDeviceLogin {
  loginId: string;
  verificationUrl: string;
  userCode: string;
}

export interface CodexLoginCompletion {
  loginId: string | null;
  success: boolean;
  error: string | null;
}

type AuthListener = (state: CodexAuthState) => void;
type LoginListener = (completion: CodexLoginCompletion) => void;

export const CLAUDE_LOGIN_HINT = "Войди на сервере командой claude auth login (или задай ANTHROPIC_API_KEY)";
const POLL_INTERVAL_MS = 60_000;

export class CodexAuthService {
  private readonly authListeners = new Set<AuthListener>();
  private readonly loginListeners = new Set<LoginListener>();
  private cachedState: CodexAuthState | null = null;
  private pollTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly apiKeyConfigured: boolean,
    private readonly readStatus: () => Promise<ClaudeAuthStatus> = readClaudeAuthStatus,
  ) {}

  async read(): Promise<CodexAuthState> {
    const status = this.apiKeyConfigured
      ? null
      : await this.readStatus();
    const state = this.toState(status);
    const previous = this.cachedState;
    this.cachedState = state;
    if (previous && previous.ready !== state.ready) {
      for (const listener of this.authListeners) listener(state);
    }
    this.updatePolling(state);
    return state;
  }

  async isReady(): Promise<boolean> {
    return this.cachedState?.ready ?? (await this.read()).ready;
  }

  async startDeviceLogin(): Promise<CodexDeviceLogin> {
    throw new Error(CLAUDE_LOGIN_HINT);
  }

  async cancelPendingLogin(): Promise<boolean> {
    return false;
  }

  async logout(): Promise<void> {
    throw new Error("Вход общий с Claude Code и VS Code на сервере. Выйти можно командой claude auth logout");
  }

  onAuthChanged(listener: AuthListener): () => void {
    this.authListeners.add(listener);
    if (this.cachedState) this.updatePolling(this.cachedState);
    return () => this.authListeners.delete(listener);
  }

  onLoginCompleted(listener: LoginListener): () => void {
    this.loginListeners.add(listener);
    return () => this.loginListeners.delete(listener);
  }

  dispose(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.authListeners.clear();
    this.loginListeners.clear();
    this.cachedState = null;
  }

  /** While logged out, check periodically so queued work resumes after `claude auth login`. */
  private updatePolling(state: CodexAuthState): void {
    if (state.ready) {
      if (this.pollTimer) clearInterval(this.pollTimer);
      this.pollTimer = null;
      return;
    }
    if (this.pollTimer || this.authListeners.size === 0) return;
    this.pollTimer = setInterval(() => {
      void this.read().catch(() => {});
    }, POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
  }

  private toState(status: ClaudeAuthStatus | null): CodexAuthState {
    if (this.apiKeyConfigured) {
      return {
        account: { type: "apiKey" },
        requiresOpenaiAuth: false,
        ready: true,
        managedByApiKey: true,
      };
    }
    const loggedIn = status?.loggedIn === true;
    return {
      account: loggedIn
        ? {
            type: status?.authMethod ?? "claude.ai",
            email: status?.email ?? null,
            planType: status?.subscriptionType ?? null,
          }
        : null,
      requiresOpenaiAuth: !loggedIn,
      ready: loggedIn,
      managedByApiKey: false,
    };
  }
}
