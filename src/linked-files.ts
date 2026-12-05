import { realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { InputFile, type Context } from "grammy";

import { escapeHTML } from "./format.js";
import { isWithinAnyDirectory, isWithinDirectory } from "./security.js";
import { sendTextMessage, type TelegramChatId } from "./telegram-api.js";

/**
 * Files Claude links to in an answer — `[отчёт.pdf](/home/me/report.pdf)` —
 * are sent to Telegram as documents. Links to folders and line references
 * (`file.ts#L42`) are not; local links are rewritten so Telegram neither
 * drops the path nor turns `README.md` into http://README.md.
 */
export const BOT_UPLOAD_LIMIT_BYTES = 50 * 1024 * 1024;
const MAX_LINKED_FILES = 10;
const LINK_PATTERN = /(!?)\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)/gu;
const CODE_PATTERN = /```[\s\S]*?(?:```|$)|`[^`\n]*`/gu;

export interface LocalLink {
  raw: string;
  text: string;
  target: string;
  /** Absolute path the link points to (anchor and line suffix removed). */
  path: string;
  /** `file.ts#L42` / `file.ts:42`: a pointer into code, not a file to hand over. */
  lineReference: boolean;
}

export interface LinkedFilesPlan {
  files: Array<{ path: string; name: string; size: number }>;
  skipped: Array<{ name: string; reason: string }>;
  /** How each local link is rendered in the answer. */
  replacements: Map<string, string>;
}

export function findLocalLinks(markdown: string, workspace: string): LocalLink[] {
  const masked = maskCode(markdown);
  const links: LocalLink[] = [];
  for (const match of masked.matchAll(LINK_PATTERN)) {
    const start = match.index ?? 0;
    const raw = markdown.slice(start, start + match[0].length);
    const target = match[3] ?? "";
    const local = localTarget(target);
    if (!local) continue;
    const lineReference = /#L\d+/iu.test(local) || /:\d+(?::\d+)?$/u.test(local);
    const cleaned = local.replace(/#.*$/u, "").replace(/:\d+(?::\d+)?$/u, "");
    if (!cleaned) continue;
    links.push({
      raw,
      text: match[2] ?? "",
      target,
      path: path.resolve(workspace, expandHome(cleaned)),
      lineReference,
    });
  }
  return links;
}

export async function planLinkedFiles(
  markdown: string,
  options: {
    workspace: string;
    allowedRoots: string[];
    maxBytes?: number;
    /** Files in here are sent by the outbox delivery already. */
    outDir?: string;
  },
): Promise<LinkedFilesPlan> {
  const plan: LinkedFilesPlan = { files: [], skipped: [], replacements: new Map() };
  const seen = new Set<string>();
  for (const link of findLocalLinks(markdown, options.workspace)) {
    const label = link.text.trim() || path.basename(link.path);
    const asPath = `${label} (\`${displayPath(link.path)}\`)`;
    const info = await stat(link.path).catch(() => null);
    if (!info?.isFile()) {
      // Folders and missing paths stay readable instead of vanishing.
      plan.replacements.set(link.raw, label === displayPath(link.path) ? `\`${label}\`` : asPath);
      continue;
    }
    if (link.lineReference) {
      plan.replacements.set(link.raw, `\`${displayPath(link.path)}${lineSuffix(link.target)}\``);
      continue;
    }
    const real = await realpath(link.path).catch(() => link.path);
    const name = path.basename(real);
    plan.replacements.set(link.raw, `📎 ${label}`);
    if (seen.has(real)) continue;
    seen.add(real);
    if (options.outDir && isWithinDirectory(real, options.outDir)) continue;
    if (!isWithinAnyDirectory(real, options.allowedRoots)) {
      plan.skipped.push({ name, reason: "вне разрешённых папок" });
      plan.replacements.set(link.raw, asPath);
    } else if (isSecretFile(real)) {
      plan.skipped.push({ name, reason: "похоже на файл с секретами" });
      plan.replacements.set(link.raw, asPath);
    } else if (info.size > (options.maxBytes ?? BOT_UPLOAD_LIMIT_BYTES)) {
      plan.skipped.push({ name, reason: `больше ${Math.round((options.maxBytes ?? BOT_UPLOAD_LIMIT_BYTES) / 1024 / 1024)} МБ` });
      plan.replacements.set(link.raw, asPath);
    } else if (plan.files.length >= MAX_LINKED_FILES) {
      plan.skipped.push({ name, reason: `в одном ответе не больше ${MAX_LINKED_FILES} файлов` });
      plan.replacements.set(link.raw, asPath);
    } else {
      plan.files.push({ path: real, name, size: info.size });
    }
  }
  return plan;
}

export function applyLinkReplacements(markdown: string, replacements: Map<string, string>): string {
  if (replacements.size === 0) return markdown;
  const masked = maskCode(markdown);
  let result = "";
  let cursor = 0;
  for (const match of masked.matchAll(LINK_PATTERN)) {
    const start = match.index ?? 0;
    const raw = markdown.slice(start, start + match[0].length);
    const replacement = replacements.get(raw);
    if (replacement === undefined) continue;
    result += markdown.slice(cursor, start) + replacement;
    cursor = start + match[0].length;
  }
  return result + markdown.slice(cursor);
}

export async function sendLinkedFiles(
  api: Context["api"],
  chatId: TelegramChatId,
  plan: LinkedFilesPlan,
  messageThreadId?: number,
): Promise<void> {
  const threadOptions = messageThreadId ? { message_thread_id: messageThreadId } : {};
  const failed: string[] = [];
  if (plan.files.length > 0) {
    await api.sendChatAction(chatId, "upload_document", threadOptions).catch(() => {});
  }
  for (const file of plan.files) {
    try {
      await api.sendDocument(chatId, new InputFile(file.path, file.name), threadOptions);
    } catch (error) {
      failed.push(file.name);
      console.error(`Failed to send linked file ${file.path}:`, error instanceof Error ? error.message : String(error));
    }
  }
  const notes = [
    ...plan.skipped.map((item) => `${item.name} — ${item.reason}`),
    ...failed.map((name) => `${name} — Telegram не принял файл`),
  ];
  if (notes.length === 0) return;
  const plain = ["Не отправил:", ...notes.map((note) => `• ${note}`)].join("\n");
  await sendTextMessage(api, chatId, [
    "<b>Не отправил:</b>",
    ...notes.map((note) => `• ${escapeHTML(note)}`),
  ].join("\n"), { fallbackText: plain, messageThreadId }).catch(() => {});
}

export function isSecretFile(filePath: string): boolean {
  const name = path.basename(filePath).toLowerCase();
  const home = os.homedir();
  if (/^\.env(\..+)?$/u.test(name) && !name.endsWith(".example")) return true;
  if (/^(id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.netrc|\.pgpass|credentials(\.json)?|\.credentials\.json)$/u.test(name)) return true;
  if (/\.(pem|key|p12|pfx|keystore|jks)$/u.test(name)) return true;
  return [".ssh", ".gnupg", ".aws", path.join(".config", "gh")]
    .some((directory) => isWithinDirectory(filePath, path.join(home, directory)));
}

function localTarget(target: string): string | null {
  if (target.startsWith("#")) return null;
  if (/^file:\/\//iu.test(target)) return safeDecode(target.replace(/^file:\/\//iu, ""));
  if (/^[a-z][a-z0-9+.-]*:/iu.test(target)) return null;
  return safeDecode(target);
}

function maskCode(markdown: string): string {
  return markdown.replace(CODE_PATTERN, (code) => " ".repeat(code.length));
}

function expandHome(value: string): string {
  return value === "~" || value.startsWith("~/") ? path.join(os.homedir(), value.slice(1)) : value;
}

function displayPath(filePath: string): string {
  const home = os.homedir();
  return isWithinDirectory(filePath, home) && filePath !== home ? `~/${path.relative(home, filePath)}` : filePath;
}

function lineSuffix(target: string): string {
  const anchor = /#L(\d+)(?:-L?(\d+))?/iu.exec(target);
  if (anchor) return `:${anchor[1]}${anchor[2] ? `-${anchor[2]}` : ""}`;
  return /:(\d+(?::\d+)?)$/u.exec(target)?.[0] ?? "";
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
