import { existsSync, renameSync } from "node:fs";
import path from "node:path";

/** The bot used to keep its state in `.cody-tgbot`; move it once to `.claudy-tgbot`. */
export function migrateLegacyDataDirectory(workspace: string): boolean {
  const legacy = path.join(workspace, ".cody-tgbot");
  const current = path.join(workspace, ".claudy-tgbot");
  if (!existsSync(legacy) || existsSync(current)) return false;
  renameSync(legacy, current);
  console.log(`Moved bot data: ${legacy} → ${current}`);
  return true;
}
