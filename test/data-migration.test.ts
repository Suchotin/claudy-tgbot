import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { migrateLegacyDataDirectory } from "../src/data-migration.js";

describe("data directory migration", () => {
  it("moves .cody-tgbot to .claudy-tgbot once", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "claudy-migration-"));
    try {
      mkdirSync(path.join(root, ".cody-tgbot"));
      writeFileSync(path.join(root, ".cody-tgbot", "contexts.json"), "[]");

      expect(migrateLegacyDataDirectory(root)).toBe(true);
      expect(existsSync(path.join(root, ".claudy-tgbot", "contexts.json"))).toBe(true);
      expect(migrateLegacyDataDirectory(root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
