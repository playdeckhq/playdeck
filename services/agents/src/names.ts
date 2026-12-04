/**
 * Agent names. A name becomes `<name>.<agent domain>` and `<name>@<agent domain>` in S4, so it must be a safe DNS
 * label and a safe mail local part at once.
 */

/*
 * Matches 3 to 30 characters (the lookahead) made of runs of a-z and 0-9 joined by single hyphens: no leading or
 * trailing hyphen and no "--". Ruling out "--" also rules out punycode labels ("xn--..."), so a name can never pose
 * as an internationalised look-alike of another name.
 */
const NAME_PATTERN = /^(?=.{3,30}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Plan section 4.5: hostnames and mailboxes we need ourselves, or that people would trust as ours. A name is taken for
 * good once claimed and this list is checked only at create, so a name added here later does not take back an agent
 * that already has it.
 */
const RESERVED_NAMES: ReadonlySet<string> = new Set([
  "www",
  "mail",
  "api",
  "admin",
  "abuse",
  "postmaster",
  "support",
  "cf-bounce",
  "app",
  "gate",
  // A certificate authority may prove control of the agent domain, wildcard included, by mail to admin,
  // administrator, webmaster, hostmaster or postmaster (CA/B Forum Baseline Requirements 3.2.2.4.4). From S4 mail to
  // a name reaches that agent's owner, so none of the five may ever be an agent.
  "administrator",
  "hostmaster",
  "webmaster",
  // RFC 2142 mailboxes for security and network reports, and the system senders people trust as the platform's own.
  "security",
  "noc",
  "root",
  "noreply",
  "no-reply",
  "mailer-daemon",
  // Hostnames mail software looks up on a domain: the MTA-STS policy host (RFC 8461) and mail client set-up hosts.
  "mta-sts",
  "autoconfig",
  "autodiscover",
]);

/** Plan section 4.5: no name may contain our own, a sponsor's or a platform's brand, anywhere in it. */
const RESERVED_BRANDS: readonly string[] = [
  "playdeck",
  "concordium",
  "binance",
  "bnb",
  "cloudflare",
  "telegram",
  "discord",
  "slack",
];

export type NameCheck = { readonly ok: true; readonly name: string } | { readonly ok: false; readonly reason: "name_invalid" | "name_reserved" };

/** Names are never lower-cased or trimmed here: the API sends the exact name, and a silent fix would hide its bug. */
export function checkName(value: unknown): NameCheck {
  if (typeof value !== "string" || !NAME_PATTERN.test(value)) return { ok: false, reason: "name_invalid" };
  if (RESERVED_NAMES.has(value) || RESERVED_BRANDS.some((brand) => value.includes(brand))) {
    return { ok: false, reason: "name_reserved" };
  }
  return { ok: true, name: value };
}

/** True for a hostname or mailbox we keep for ourselves (the list above, not the brands). */
export function isReservedName(value: string): boolean {
  return RESERVED_NAMES.has(value);
}

export function isWellFormedName(value: string): boolean {
  return NAME_PATTERN.test(value);
}
