import { ClaudeAuthService } from "../src/claude-auth.js";

describe("ClaudeAuthService (Claude)", () => {
  it("reads signed-out and signed-in Claude Code state", async () => {
    const readStatus = vi.fn()
      .mockResolvedValueOnce({ loggedIn: false })
      .mockResolvedValueOnce({
        loggedIn: true,
        authMethod: "claude.ai",
        email: "claudy@example.com",
        subscriptionType: "pro",
      });
    const auth = new ClaudeAuthService(false, readStatus);

    await expect(auth.read()).resolves.toEqual({
      account: null,
      requiresOpenaiAuth: true,
      ready: false,
      managedByApiKey: false,
    });
    await expect(auth.read()).resolves.toEqual({
      account: { type: "claude.ai", email: "claudy@example.com", planType: "pro" },
      requiresOpenaiAuth: false,
      ready: true,
      managedByApiKey: false,
    });
    auth.dispose();
  });

  it("notifies listeners when the shared login becomes ready", async () => {
    const readStatus = vi.fn()
      .mockResolvedValueOnce({ loggedIn: false })
      .mockResolvedValueOnce({ loggedIn: true, subscriptionType: "max" });
    const auth = new ClaudeAuthService(false, readStatus);
    const listener = vi.fn();
    await auth.read();
    auth.onAuthChanged(listener);

    await auth.read();

    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ ready: true }));
    auth.dispose();
  });

  it("treats an ANTHROPIC_API_KEY as ready without asking the CLI", async () => {
    const readStatus = vi.fn();
    const auth = new ClaudeAuthService(true, readStatus);

    await expect(auth.read()).resolves.toMatchObject({ ready: true, managedByApiKey: true });
    expect(readStatus).not.toHaveBeenCalled();
  });

  it("never starts a login or logout from Telegram", async () => {
    const auth = new ClaudeAuthService(false, vi.fn());

    await expect(auth.startDeviceLogin()).rejects.toThrow("claude auth login");
    await expect(auth.logout()).rejects.toThrow("claude auth logout");
    await expect(auth.cancelPendingLogin()).resolves.toBe(false);
  });
});
