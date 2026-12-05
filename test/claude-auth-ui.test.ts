import { renderAccountView } from "../src/claude-auth-ui.js";

describe("Claude auth UI", () => {
  it("asks the owner to log in on the server and lets them re-check", () => {
    const signedOut = {
      account: null,
      requiresOpenaiAuth: true,
      ready: false,
      managedByApiKey: false,
    };

    const ownerView = renderAccountView(signedOut, true);
    expect(ownerView.plain).toContain("claude auth login");
    expect(ownerView.keyboard.inline_keyboard.flat()).toContainEqual(expect.objectContaining({
      text: "Проверить",
      callback_data: "settings:account",
    }));
    expect(renderAccountView(signedOut, false).plain).toContain("владелец Клоди");
    expect(renderAccountView(signedOut, false).keyboard.inline_keyboard.flat()
      .map((button) => button.text)).not.toContain("Проверить");
  });

  it("shows the shared Claude subscription without a Telegram logout", () => {
    const view = renderAccountView({
      account: { type: "claude.ai", email: "claudy@example.com", planType: "pro" },
      requiresOpenaiAuth: false,
      ready: true,
      managedByApiKey: false,
    }, true);

    expect(view.plain).toContain("Claude Pro");
    expect(view.plain).toContain("claudy@example.com");
    expect(view.plain).toContain("VS Code");
    expect(view.keyboard.inline_keyboard.flat().map((button) => button.text)).not.toContain("Выйти");
  });

  it("describes a server-managed Anthropic API key", () => {
    const view = renderAccountView({
      account: { type: "apiKey" },
      requiresOpenaiAuth: false,
      ready: true,
      managedByApiKey: true,
    }, true);

    expect(view.plain).toContain("Anthropic API");
    expect(view.plain).toContain("ANTHROPIC_API_KEY");
  });
});
