import type { Power } from "./levels";

export const CAP_KINDS = ["computer_seconds", "outbound_requests", "mail_sent"] as const;
export type CapKind = (typeof CAP_KINDS)[number];

const CAP_KIND_SET: ReadonlySet<string> = new Set(CAP_KINDS);

function isCapKind(value: string): value is CapKind {
  return CAP_KIND_SET.has(value);
}

export function parseCapKind(value: string): CapKind | null {
  return isCapKind(value) ? value : null;
}

/**
 * Daily caps per agent per UTC day. Plan section 7: until mainnet, test-network identities are free and can be
 * scripted, so each agent gets daily caps on computer seconds, outbound requests and mail. These are STARTING
 * NUMBERS, to be tuned once S0 and S2 measure real use.
 */
export const DAILY_CAPS: Readonly<Record<CapKind, number>> = {
  // One hour of computer a day. At the standard-1 rates of plan section 11 (at most $0.074 an hour flat out) that
  // bounds one agent at about $2.22 a month, so a hundred scripted agents cannot drain the credits. The bound holds
  // because every second the computer is up counts: each command's run time, plus the time it is up with no command
  // running (start, saves, idle minutes, whatever a command left in the background), which the computer's alarm charges
  // every minute. Once none is left, commands are refused and the computer saves and stops at its next check.
  computer_seconds: 3600,
  // Enough for a few package installs (one npm install can make hundreds of requests), too few for bulk scraping
  // from our address range.
  outbound_requests: 2000,
  // Mail out needs facts and the owner's yes every time; 20 a day covers a person's own correspondence while keeping
  // a misused agent from hurting the agent domain's sending reputation.
  mail_sent: 20,
};

/** The power a use of each cap belongs to, so recording usage is refused exactly when the action itself would be. */
export const CAP_POWER: Readonly<Record<CapKind, Power>> = {
  computer_seconds: "computer_run",
  // Requests leave from the computer. Packages mode is a level 1 power; the open web (level 2) is checked by the body
  // for every request the Outbound handler passes on (AgentBody.admitOutbound).
  outbound_requests: "computer_run",
  mail_sent: "mail_out",
};

/** The UTC calendar day of a moment, as YYYY-MM-DD. Caps reset when this changes. */
export function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** For Retry-After on a cap refusal: caps reset at the next UTC midnight. At least 1, so a client never retries at once. */
export function secondsUntilNextUtcDay(nowMs: number): number {
  const next = new Date(nowMs);
  next.setUTCHours(24, 0, 0, 0);
  return Math.max(1, Math.ceil((next.getTime() - nowMs) / 1000));
}
