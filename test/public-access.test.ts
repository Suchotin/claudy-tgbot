import { describeStranger, PublicAccessCooldown } from "../src/public-access.js";

describe("access whitelist helpers", () => {
  it("describes an outsider for the log", () => {
    expect(describeStranger(
      { id: 42, username: "stranger", first_name: "Иван" },
      { id: -100, type: "group" },
    )).toBe("id=42 @stranger (Иван) in group chat -100");
    expect(describeStranger(undefined, undefined)).toBe("unknown sender");
  });

  it("logs the same visitor at most once a minute", () => {
    const cooldown = new PublicAccessCooldown(60_000);
    expect(cooldown.shouldSend(101, 1_000)).toBe(true);
    expect(cooldown.shouldSend(101, 60_999)).toBe(false);
    expect(cooldown.shouldSend(101, 61_000)).toBe(true);
    expect(cooldown.shouldSend(202, 61_001)).toBe(true);
  });
});
