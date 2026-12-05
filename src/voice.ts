import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

/**
 * Local speech recognition through onnx-asr (tools/asr-worker.py).
 *
 * The default model is Sber's GigaAM v4 E2E: on Russian it makes several times
 * fewer errors than Whisper or Parakeet and restores punctuation. The worker
 * keeps the model in memory and is stopped after a period of silence.
 */
export interface TranscriptionResult {
  text: string;
  backend: "onnx-asr";
  durationMs: number;
  detail?: string;
}

export const DEFAULT_ASR_MODEL = "gigaam-v4-e2e-rnnt";

export interface SpeechRecognizerOptions {
  command: string;
  args: string[];
  model: string;
  idleMs?: number;
  loadTimeoutMs?: number;
  requestTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: { text: string; audioSeconds?: number; elapsedMs?: number }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class SpeechRecognizer {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly stderrTail: string[] = [];
  private nextId = 1;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: SpeechRecognizerOptions) {}

  async transcribe(filePath: string): Promise<TranscriptionResult> {
    const startedAt = Date.now();
    this.clearIdle();
    try {
      await this.ensureStarted();
      const result = await this.request(filePath);
      return {
        text: result.text,
        backend: "onnx-asr",
        durationMs: Date.now() - startedAt,
        detail: [
          this.options.model,
          result.audioSeconds !== undefined ? `${result.audioSeconds} с аудио` : undefined,
        ].filter(Boolean).join(" / "),
      };
    } finally {
      this.scheduleIdle();
    }
  }

  dispose(): void {
    this.clearIdle();
    this.stop(new Error("Распознавание речи остановлено"));
  }

  isRunning(): boolean {
    return this.child !== null;
  }

  private ensureStarted(): Promise<void> {
    if (this.child && this.ready) return this.ready;
    const child = spawn(this.options.command, this.options.args, { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    this.stderrTail.length = 0;
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    this.ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const loadTimer = setTimeout(() => {
      rejectReady(new Error("Модель распознавания речи не загрузилась вовремя"));
      this.stop(new Error("Модель распознавания речи не загрузилась вовремя"));
    }, this.options.loadTimeoutMs ?? 180_000);

    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (message.ready === true) {
        clearTimeout(loadTimer);
        resolveReady();
        return;
      }
      const id = typeof message.id === "string" ? message.id : undefined;
      const pending = id ? this.pending.get(id) : undefined;
      if (!id || !pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (typeof message.error === "string") {
        pending.reject(new Error(`Не удалось распознать речь: ${message.error}`));
        return;
      }
      pending.resolve({
        text: typeof message.text === "string" ? message.text : "",
        ...(typeof message.audioSeconds === "number" ? { audioSeconds: message.audioSeconds } : {}),
        ...(typeof message.elapsedMs === "number" ? { elapsedMs: message.elapsedMs } : {}),
      });
    });
    readline.createInterface({ input: child.stderr }).on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.stderrTail.push(trimmed);
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    });
    child.once("error", (error) => {
      clearTimeout(loadTimer);
      const failure = new Error(`Не удалось запустить распознавание речи: ${error.message}`);
      rejectReady(failure);
      this.stop(failure);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(loadTimer);
      if (this.child !== child) return;
      const detail = this.stderrTail.slice(-3).join(" | ");
      const failure = new Error(
        `Распознавание речи завершилось (${signal ?? `код ${code ?? "?"}`})${detail ? `: ${detail}` : ""}`,
      );
      rejectReady(failure);
      this.stop(failure);
    });
    return this.ready;
  }

  private request(filePath: string): Promise<{ text: string; audioSeconds?: number; elapsedMs?: number }> {
    const child = this.child;
    if (!child) return Promise.reject(new Error("Распознавание речи не запущено"));
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Распознавание речи заняло слишком много времени"));
        // A stuck worker would block every later message: start afresh.
        this.stop(new Error("Распознавание речи перезапущено"));
      }, this.options.requestTimeoutMs ?? 10 * 60_000);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, path: filePath })}\n`);
    });
  }

  private stop(reason: Error): void {
    const child = this.child;
    this.child = null;
    this.ready = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    this.pending.clear();
    if (child && child.exitCode === null) child.kill("SIGTERM");
  }

  private scheduleIdle(): void {
    this.clearIdle();
    if (this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => this.stop(new Error("idle")), this.options.idleMs ?? 10 * 60_000);
    this.idleTimer.unref?.();
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

export function speechRecognizerOptionsFromEnvironment(cwd = process.cwd()): SpeechRecognizerOptions {
  const python = process.env.CLAUDY_ASR_PYTHON?.trim() || path.join(cwd, ".venv-asr", "bin", "python");
  if (path.isAbsolute(python) && !existsSync(python)) {
    throw new Error("Распознавание речи не установлено: выполни в папке бота npm run setup:asr");
  }
  const model = process.env.CLAUDY_ASR_MODEL?.trim() || DEFAULT_ASR_MODEL;
  const quantization = process.env.CLAUDY_ASR_QUANTIZATION?.trim() || "int8";
  const language = process.env.CLAUDY_ASR_LANGUAGE?.trim() || (model.includes("multilingual") ? "ru-en" : "");
  const idleMinutes = Number(process.env.CLAUDY_ASR_IDLE_MINUTES ?? "10");
  return {
    command: python,
    args: [
      "-I",
      path.join(cwd, "tools", "asr-worker.py"),
      "--model",
      model,
      "--quantization",
      quantization,
      ...(language ? ["--language", language] : []),
    ],
    model,
    idleMs: Number.isFinite(idleMinutes) && idleMinutes > 0 ? idleMinutes * 60_000 : 10 * 60_000,
  };
}

let recognizer: SpeechRecognizer | null = null;

export async function transcribeAudio(filePath: string): Promise<TranscriptionResult> {
  recognizer ??= new SpeechRecognizer(speechRecognizerOptionsFromEnvironment());
  const result = await recognizer.transcribe(filePath);
  console.log(JSON.stringify({
    event: "voice_transcription",
    backend: result.backend,
    status: "ok",
    durationMs: result.durationMs,
    detail: result.detail,
  }));
  return result;
}

export function shutdownSpeechRecognizer(): void {
  recognizer?.dispose();
  recognizer = null;
}

/** For tests. */
export function _setSpeechRecognizer(next: SpeechRecognizer | null): void {
  recognizer?.dispose();
  recognizer = next;
}

export function buildVoiceAgentPrompt(transcript: string): string {
  return [
    "[Контекст голосового сообщения]",
    "Пользователь отправил это сообщение голосом, а текст ниже получен автоматическим распознаванием речи и может содержать ошибки.",
    "Не изобретай новые термины и не приписывай смысл искажённым словам. Если неоднозначность существенно влияет на ответ или действие, коротко переспроси пользователя.",
    "",
    "[Расшифровка]",
    transcript,
  ].join("\n");
}
