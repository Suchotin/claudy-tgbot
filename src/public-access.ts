/** Access control helpers: only TELEGRAM_ALLOWED_USER_IDS may use the bot. */

/** Throttles how often an attempt by the same outsider is logged. */
export class PublicAccessCooldown {
  private readonly sentAt = new Map<number, number>();

  constructor(private readonly cooldownMs = 60_000) {}

  shouldSend(userId: number, now = Date.now()): boolean {
    const previous = this.sentAt.get(userId);
    if (previous !== undefined && now - previous < this.cooldownMs) return false;
    this.sentAt.set(userId, now);
    if (this.sentAt.size > 10_000) this.removeExpired(now);
    return true;
  }

  private removeExpired(now: number): void {
    for (const [userId, sentAt] of this.sentAt) {
      if (now - sentAt >= this.cooldownMs) this.sentAt.delete(userId);
    }
  }
}

export function describeStranger(
  from: { id: number; username?: string; first_name?: string } | undefined,
  chat: { id: number; type: string } | undefined,
): string {
  const who = from
    ? `id=${from.id}${from.username ? ` @${from.username}` : ""}${from.first_name ? ` (${from.first_name})` : ""}`
    : "unknown sender";
  return chat ? `${who} in ${chat.type} chat ${chat.id}` : who;
}
