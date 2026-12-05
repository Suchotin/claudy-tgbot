import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildVoiceAgentPrompt,
  DEFAULT_ASR_MODEL,
  SpeechRecognizer,
  speechRecognizerOptionsFromEnvironment,
} from "../src/voice.js";

const fakeWorker = path.resolve("test/fixtures/fake-asr-worker.mjs");

function recognizer(overrides: Partial<ConstructorParameters<typeof SpeechRecognizer>[0]> = {}) {
  return new SpeechRecognizer({ command: process.execPath, args: [fakeWorker], model: "fake", ...overrides });
}

describe("voice transcription", () => {
  const envKeys = ["CLAUDY_ASR_PYTHON", "CLAUDY_ASR_MODEL", "CLAUDY_ASR_LANGUAGE", "CLAUDY_ASR_QUANTIZATION"] as const;
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of envKeys) saved.set(key, process.env[key]);
  });

  afterEach(() => {
    for (const key of envKeys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("keeps one worker with the model loaded across messages", async () => {
    const speech = recognizer();
    try {
      const first = await speech.transcribe("/tmp/one.oga");
      const second = await speech.transcribe("/tmp/two.oga");

      expect(first).toMatchObject({ backend: "onnx-asr", detail: "fake / 1.5 с аудио" });
      expect(first.text.endsWith(":/tmp/one.oga")).toBe(true);
      expect(first.text.split(":")[0]).toBe(second.text.split(":")[0]);
    } finally {
      speech.dispose();
    }
  });

  it("reports recognition errors and restarts after a crash", async () => {
    const speech = recognizer();
    try {
      await expect(speech.transcribe("/tmp/broken.oga")).rejects.toThrow("Не удалось распознать речь: LibsndfileError");
      const before = (await speech.transcribe("/tmp/ok.oga")).text.split(":")[0];
      await expect(speech.transcribe("/tmp/crash.oga")).rejects.toThrow("код 3");
      const after = (await speech.transcribe("/tmp/ok.oga")).text.split(":")[0];
      expect(after).not.toBe(before);
    } finally {
      speech.dispose();
    }
  });

  it("gives up on a stuck request and stops the worker when idle", async () => {
    const speech = recognizer({ requestTimeoutMs: 200, idleMs: 100 });
    try {
      await expect(speech.transcribe("/tmp/stuck.oga")).rejects.toThrow("слишком много времени");
      await speech.transcribe("/tmp/ok.oga");
      expect(speech.isRunning()).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(speech.isRunning()).toBe(false);
    } finally {
      speech.dispose();
    }
  });

  it("defaults to GigaAM and adds a language for multilingual models", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "claudy-asr-"));
    try {
      process.env.CLAUDY_ASR_PYTHON = "python3";
      delete process.env.CLAUDY_ASR_MODEL;
      delete process.env.CLAUDY_ASR_LANGUAGE;
      expect(speechRecognizerOptionsFromEnvironment(root)).toMatchObject({
        command: "python3",
        model: DEFAULT_ASR_MODEL,
        args: ["-I", path.join(root, "tools", "asr-worker.py"), "--model", "gigaam-v4-e2e-rnnt", "--quantization", "int8"],
      });

      process.env.CLAUDY_ASR_MODEL = "gigaam-multilingual-v2-e2e-rnnt";
      expect(speechRecognizerOptionsFromEnvironment(root).args.slice(-2)).toEqual(["--language", "ru-en"]);

      delete process.env.CLAUDY_ASR_PYTHON;
      expect(() => speechRecognizerOptionsFromEnvironment(root)).toThrow("npm run setup:asr");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("frames the transcript as possibly imperfect speech recognition", () => {
    expect(buildVoiceAgentPrompt("привет")).toContain("[Расшифровка]\nпривет");
  });
});
