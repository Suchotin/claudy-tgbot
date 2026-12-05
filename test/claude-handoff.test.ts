import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  claudeProjectMemoryDirectory,
  generateHandoffNote,
  HANDOFF_MEMORY_FILE,
  upsertMemoryIndex,
  writeHandoffMemory,
} from "../src/claude-handoff.js";
import { projectForFolder, renderHandoffResult } from "../src/handoff-ui.js";
import type { ProjectRecord } from "../src/project-store.js";

const source = {
  sessionId: "4eed6077-caa6-416f-a5d4-3408f221e1ca",
  cwd: "/home/me/my project",
  title: "Тесты reader",
  date: new Date("2026-12-05T15:00:00Z"),
};

describe("handoff to Claude Code", () => {
  it("names memory folders the way Claude Code does", () => {
    expect(claudeProjectMemoryDirectory("/home/desktop/Supercritical_stability_PINN", "/c"))
      .toBe("/c/projects/-home-desktop-Supercritical-stability-PINN/memory");
  });

  it("asks a forked, unsaved copy of the session for the note", async () => {
    const run = vi.fn(async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: "  ## Цель\nТесты  " } as never;
    });

    await expect(generateHandoffNote({ sessionId: "s1", cwd: "/w", model: "opus", run })).resolves.toBe("## Цель\nТесты");
    expect(run.mock.calls[0]?.[0].options).toMatchObject({
      resume: "s1",
      forkSession: true,
      persistSession: false,
      tools: [],
      cwd: "/w",
      model: "opus",
    });
  });

  it("writes the note into project memory and keeps one index line", async () => {
    const config = await mkdtemp(path.join(os.tmpdir(), "claude-config-"));
    try {
      const memory = claudeProjectMemoryDirectory("/home/me/app", config);
      await mkdir(memory, { recursive: true });
      await writeFile(path.join(memory, "MEMORY.md"), "- [Старое](old.md) — заметка\n");

      await writeHandoffMemory("/home/me/app", "## Цель\nТесты", source, config);
      await writeHandoffMemory("/home/me/app", "## Цель\nЕщё тесты", { ...source, title: "Второй" }, config);

      const note = await readFile(path.join(memory, HANDOFF_MEMORY_FILE), "utf8");
      expect(note).toMatch(/^---\nname: telegram-handoff\n/u);
      expect(note).toContain("Ещё тесты");
      expect(note).toContain("cd '/home/me/my project' && claude --resume 4eed6077");
      const index = await readFile(path.join(memory, "MEMORY.md"), "utf8");
      expect(index.split("\n").filter((line) => line.includes(HANDOFF_MEMORY_FILE))).toHaveLength(1);
      expect(index).toContain("- [Старое](old.md) — заметка");
      expect(index).toContain("«Второй»");
    } finally {
      await rm(config, { recursive: true, force: true });
    }
  });

  it("appends to an empty index", () => {
    expect(upsertMemoryIndex("", "- line")).toBe("- line\n");
  });

  it("picks the most specific project for a dialog folder", () => {
    const project = (id: string, workspace: string) => ({ id, name: id, workspace }) as ProjectRecord;
    const projects = [project("home", "/home/me"), project("app", "/home/me/app")];

    expect(projectForFolder(projects, "/home/me/app/src")?.id).toBe("app");
    expect(projectForFolder(projects, "/home/me/other")?.id).toBe("home");
    expect(projectForFolder(projects, "/srv")).toBeUndefined();
  });

  it("explains how to continue the same dialog", () => {
    const html = renderHandoffResult(
      { threadId: source.sessionId, workspace: "/home/me", title: "Тесты" },
      { id: "app", name: "App", workspace: "/home/me/app" } as ProjectRecord,
      "## Цель",
    );

    expect(html).toContain("Контекст передан в «App»");
    expect(html).toContain("cd /home/me &amp;&amp; claude --resume 4eed6077");
    expect(html).toContain("Диалоги через «Обсудить проект» сразу идут в папке проекта");
    expect(html).toContain("<blockquote expandable>## Цель</blockquote>");
  });
});
