import { ClaudeCommandCatalog, parseSlashText } from "../src/quick-commands.js";
import { renderRewindConfirmation, RewindTargets } from "../src/rewind-ui.js";

describe("quick commands", () => {
  it("parses Claude Code commands from chat text", () => {
    expect(parseSlashText("/code-review high src/")).toEqual({ name: "code-review", args: "high src/" });
    expect(parseSlashText("/init@claudy_tgbot")).toEqual({ name: "init", args: "" });
    expect(parseSlashText("/home/desktop что это?")).toBeNull();
    expect(parseSlashText("не команда")).toBeNull();
  });

  it("finds commands by name or alias and caches the list per folder", async () => {
    const list = vi.fn().mockResolvedValue([
      { name: "usage", description: "", argumentHint: "", aliases: ["cost"], builtin: true },
      { name: "dataviz", description: "", argumentHint: "" },
    ]);
    const catalog = new ClaudeCommandCatalog(list);

    expect((await catalog.find("/w", "cost"))?.name).toBe("usage");
    expect((await catalog.find("/w", "dataviz"))?.name).toBe("dataviz");
    expect(await catalog.find("/w", "home")).toBeUndefined();
    expect(list).toHaveBeenCalledTimes(1);
  });
});

describe("rewind", () => {
  it("keeps short button ids per Telegram context", () => {
    const targets = new RewindTargets();
    const id = targets.register("42", { threadId: "t", workspace: "/w", messageId: "m", changedFiles: ["/w/a"] });

    expect(id).toMatch(/^[a-f0-9]{10}$/u);
    expect(targets.get(id)).toMatchObject({ contextKey: "42", messageId: "m" });
  });

  it("asks before rewinding and explains what is not undone", () => {
    const html = renderRewindConfirmation({ canRewind: true, filesChanged: ["/w/a.ts", "/w/b.ts"], insertions: 3, deletions: 7 });

    expect(html).toContain("Откатить 2 файла (+3 −7)?");
    expect(html).toContain("команды в терминале не откатываются");
  });
});
