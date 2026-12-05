import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { applyLinkReplacements, findLocalLinks, isSecretFile, planLinkedFiles } from "../src/linked-files.js";

describe("files linked in answers", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "claudy-links-"));
    mkdirSync(path.join(root, "reports"));
    mkdirSync(path.join(root, "out"));
    writeFileSync(path.join(root, "reports", "q3.pdf"), "pdf");
    writeFileSync(path.join(root, "notes.md"), "notes");
    writeFileSync(path.join(root, ".env"), "TOKEN=1");
    writeFileSync(path.join(root, "big.bin"), Buffer.alloc(2048));
    writeFileSync(path.join(root, "out", "result.csv"), "a,b");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("finds local links, skipping web links and code", () => {
    const links = findLocalLinks([
      `[Отчёт](${root}/reports/q3.pdf), [заметки](notes.md), [сайт](https://example.com)`,
      `[строка](src/a.ts#L12) [строка2](src/b.ts:7) [файл](file://${root}/notes.md)`,
      "`[не ссылка](x.md)` и ```\n[тоже](y.md)\n```",
    ].join("\n"), root);

    expect(links.map((link) => [link.text, link.path, link.lineReference])).toEqual([
      ["Отчёт", `${root}/reports/q3.pdf`, false],
      ["заметки", `${root}/notes.md`, false],
      ["строка", `${root}/src/a.ts`, true],
      ["строка2", `${root}/src/b.ts`, true],
      ["файл", `${root}/notes.md`, false],
    ]);
  });

  it("sends linked files once, keeps folders as paths and refuses secrets and oversized files", async () => {
    const answer = [
      `Готово: [Отчёт](${root}/reports/q3.pdf) и ещё раз [он же](reports/q3.pdf).`,
      `Папка: [reports](${root}/reports). Ключи: [.env](${root}/.env). Архив: [big](${root}/big.bin).`,
      `Выдача: [result](${root}/out/result.csv). Чужое: [passwd](/etc/passwd).`,
    ].join("\n");

    const plan = await planLinkedFiles(answer, {
      workspace: root,
      allowedRoots: [root],
      maxBytes: 1024,
      outDir: path.join(root, "out"),
    });

    expect(plan.files.map((file) => file.name)).toEqual(["q3.pdf"]);
    expect(plan.skipped).toEqual([
      { name: ".env", reason: "похоже на файл с секретами" },
      { name: "big.bin", reason: "больше 0 МБ" },
      { name: "passwd", reason: "вне разрешённых папок" },
    ]);
    const shown = applyLinkReplacements(answer, plan.replacements);
    expect(shown).toContain("Готово: 📎 Отчёт и ещё раз 📎 он же.");
    expect(shown).toContain(`Папка: reports (\`${root}/reports\`)`);
    expect(shown).toContain(`Ключи: .env (\`${root}/.env\`)`);
    expect(shown).toContain("Выдача: 📎 result.");
    expect(shown).not.toContain("](");
  });

  it("turns line references into plain code paths without sending files", async () => {
    writeFileSync(path.join(root, "a.ts"), "x");
    const answer = "Смотри [a.ts:3](a.ts#L3).";

    const plan = await planLinkedFiles(answer, { workspace: root, allowedRoots: [root] });

    expect(plan.files).toEqual([]);
    expect(applyLinkReplacements(answer, plan.replacements)).toBe(`Смотри \`${root}/a.ts:3\`.`);
  });

  it("recognises files with secrets", () => {
    expect(isSecretFile("/w/.env.production")).toBe(true);
    expect(isSecretFile("/w/.env.example")).toBe(false);
    expect(isSecretFile("/w/server.pem")).toBe(true);
    expect(isSecretFile(path.join(os.homedir(), ".ssh", "config"))).toBe(true);
    expect(isSecretFile("/w/report.pdf")).toBe(false);
  });
});
