import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadConfig } from "../src/config.js";

const ENV_KEYS = [
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_API_ROOT",
  "TELEGRAM_ALLOWED_USER_IDS",
  "TELEGRAM_OWNER_USER_ID",
  "APPROVED_DIRECTORY",
  "APPROVED_DIRECTORIES",
  "CLAUDE_WORKSPACE",
  "MAX_FILE_SIZE",
  "CLAUDE_API_KEY",
  "CLAUDE_MODEL",
  "CLAUDE_AUTOMATION_MODEL",
  "CLAUDY_TIMEZONE",
  "AUTOMATION_MIN_INTERVAL_MINUTES",
  "MAX_ACTIVE_AUTOMATIONS",
  "MAX_PARALLEL_AUTOMATIONS",
  "OPENROUTER_VIDEOTOOL_API_KEY",
  "OPENROUTER_VIDEOTOOL",
  "OPENROUTER_VIDEOTOOL_API_URL",
  "CLAUDY_VIDEO_ANALYSIS_MODEL",
  "CLAUDY_VIDEO_ANALYSIS_PUBLIC_ROOT",
  "CLAUDY_VIDEO_ANALYSIS_PUBLIC_BASE_URL",
  "CLAUDY_VIDEO_ANALYSIS_AUDIT_PATH",
  "CLAUDY_MEDIA_TRANSCRIPTION_AUDIT_PATH",
  "CLAUDE_SANDBOX_MODE",
  "CLAUDE_APPROVAL_POLICY",
  "MAX_PARALLEL_CLAUDE_TASKS",
  "CLAUDY_WORKSPACE",
  "ANTHROPIC_API_KEY",
  "CLAUDE_MODEL",
  "CLAUDE_AUTOMATION_MODEL",
  "CLAUDE_SANDBOX_MODE",
  "CLAUDE_APPROVAL_POLICY",
  "MAX_PARALLEL_TASKS",
] as const;

describe("loadConfig", () => {
  let root: string;
  let previousCwd: string;
  const previousEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "claudy-tgbot-config-"));
    previousCwd = process.cwd();
    process.chdir(root);
    for (const key of ENV_KEYS) {
      previousEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    process.env.TELEGRAM_ALLOWED_USER_IDS = "123";
    process.env.APPROVED_DIRECTORY = root;
  });

  afterEach(() => {
    process.chdir(previousCwd);
    for (const key of ENV_KEYS) {
      const value = previousEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    previousEnv.clear();
    rmSync(root, { recursive: true, force: true });
  });

  it("loads the minimal fixed runtime configuration", () => {
    const config = loadConfig();

    expect(config.telegramAllowedUserIds).toEqual([123]);
    expect(config.telegramApiRoot).toBe("https://api.telegram.org");
    expect(config.telegramLocalMode).toBe(false);
    expect(config.maxFileSize).toBe(20 * 1024 * 1024);
    expect(config.telegramAllowedUserIdSet.has(123)).toBe(true);
    expect(config.telegramOwnerUserId).toBe(123);
    expect(config.workspace).toBe(root);
    expect(config.approvedDirectories).toEqual([root]);
    expect(config.claudeSandboxMode).toBe("workspace-write");
    expect(config.claudeApprovalPolicy).toBe("on-request");
    expect(config.maxParallelClaudeTasks).toBe(2);
    expect(config.automationTimezone).toBe("Europe/Moscow");
    expect(config.automationMinIntervalMinutes).toBe(15);
    expect(config.maxActiveAutomations).toBe(20);
    expect(config.maxParallelAutomations).toBe(2);
    expect(config.openRouterVideoToolApiKey).toBeUndefined();
    expect(config.videoAnalysisModel).toBe("qwen/qwen3.7-flash");
    expect(config.videoAnalysisPublicBaseUrl).toBe("");
  });

  it("loads the dedicated OpenRouter video-tool configuration", () => {
    process.env.OPENROUTER_VIDEOTOOL_API_KEY = "private-test-key";
    process.env.CLAUDY_VIDEO_ANALYSIS_MODEL = "example/video-model";
    process.env.CLAUDY_VIDEO_ANALYSIS_PUBLIC_BASE_URL = "https://files.example.test/video/";
    process.env.CLAUDY_VIDEO_ANALYSIS_PUBLIC_ROOT = "/srv/video";

    const config = loadConfig();

    expect(config.openRouterVideoToolApiKey).toBe("private-test-key");
    expect(config.videoAnalysisModel).toBe("example/video-model");
    expect(config.videoAnalysisPublicBaseUrl).toBe("https://files.example.test/video");
  });

  it("requires public storage settings once a video key is set", () => {
    process.env.OPENROUTER_VIDEOTOOL_API_KEY = "private-test-key";

    expect(() => loadConfig()).toThrow("CLAUDY_VIDEO_ANALYSIS_PUBLIC_ROOT");
  });

  it("rejects a non-HTTPS video analysis endpoint", () => {
    process.env.OPENROUTER_VIDEOTOOL_API_URL = "http://openrouter.example.test";

    expect(() => loadConfig()).toThrow("OPENROUTER_VIDEOTOOL_API_URL");
  });

  it("uses the local Bot API defaults when a custom API root is configured", () => {
    process.env.TELEGRAM_API_ROOT = "http://127.0.0.1:8081";

    const config = loadConfig();

    expect(config.telegramApiRoot).toBe("http://127.0.0.1:8081");
    expect(config.telegramLocalMode).toBe(true);
    expect(config.maxFileSize).toBe(2 * 1024 * 1024 * 1024);
  });

  it("does not mistake the public API with a trailing slash for local mode", () => {
    process.env.TELEGRAM_API_ROOT = "https://api.telegram.org/";

    const config = loadConfig();

    expect(config.telegramApiRoot).toBe("https://api.telegram.org");
    expect(config.telegramLocalMode).toBe(false);
  });

  it("accepts an explicitly configured fixed Claude launch policy", () => {
    process.env.CLAUDE_SANDBOX_MODE = "danger-full-access";
    process.env.CLAUDE_APPROVAL_POLICY = "on-request";

    const config = loadConfig();

    expect(config.claudeSandboxMode).toBe("danger-full-access");
    expect(config.claudeApprovalPolicy).toBe("on-request");
  });

  it("supports a dedicated automation model and validates its timezone", () => {
    process.env.CLAUDE_MODEL = "gpt-chat";
    process.env.CLAUDE_AUTOMATION_MODEL = "gpt-automation";
    process.env.CLAUDY_TIMEZONE = "Asia/Yekaterinburg";

    const config = loadConfig();

    expect(config.claudeModel).toBe("gpt-chat");
    expect(config.automationModel).toBe("gpt-automation");
    expect(config.automationTimezone).toBe("Asia/Yekaterinburg");

    process.env.CLAUDY_TIMEZONE = "Mars/Olympus";
    expect(() => loadConfig()).toThrow("Invalid CLAUDY_TIMEZONE");
  });

  it("keeps the workspace inside an approved root", () => {
    process.env.CLAUDY_WORKSPACE = path.dirname(root);

    expect(() => loadConfig()).toThrow("CLAUDY_WORKSPACE must stay inside APPROVED_DIRECTORIES");
  });

  it("parses multiple owner ids", () => {
    process.env.TELEGRAM_ALLOWED_USER_IDS = "123,456";

    const config = loadConfig();

    expect(config.telegramAllowedUserIds).toEqual([123, 456]);
    expect(config.telegramOwnerUserId).toBe(123);
  });

  it("accepts an explicit owner from the allowlist", () => {
    process.env.TELEGRAM_ALLOWED_USER_IDS = "123,456";
    process.env.TELEGRAM_OWNER_USER_ID = "456";

    expect(loadConfig().telegramOwnerUserId).toBe(456);
  });

  it("rejects an owner outside the allowlist", () => {
    process.env.TELEGRAM_ALLOWED_USER_IDS = "123,456";
    process.env.TELEGRAM_OWNER_USER_ID = "789";

    expect(() => loadConfig()).toThrow("must be listed in TELEGRAM_ALLOWED_USER_IDS");
  });

  it("rejects malformed owner ids", () => {
    process.env.TELEGRAM_ALLOWED_USER_IDS = "not-a-number";

    expect(() => loadConfig()).toThrow("Invalid Telegram user id");
  });
});
