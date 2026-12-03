/**
 * What may leave an agent's computer (plan section 4.4). Pure: the body evaluates it for every request the Outbound
 * handler receives, so one place decides, with the body's current mode and level. Ported from
 * services/agents-s0/src/outbound.ts, whose rules were measured end to end (services/agents-s0/RESULTS.md, rows 23-42).
 */

export const NETWORK_MODES = ["off", "packages", "open"] as const;
export type NetworkMode = (typeof NETWORK_MODES)[number];

/** Plan section 4.4: downloads only, until the owner raises the level and asks for more. */
export const DEFAULT_NETWORK_MODE: NetworkMode = "packages";

export function isNetworkMode(value: unknown): value is NetworkMode {
  return NETWORK_MODES.some((mode) => mode === value);
}

export type OutboundDecision = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

/** The parts of one outbound request that the policy reads. */
export interface OutboundRequest {
  readonly method: string;
  readonly url: URL;
  /** The request's Content-Type header, or null when it has none. */
  readonly contentType: string | null;
}

const ALLOW: OutboundDecision = { allowed: true };

const PACKAGE_HOSTS: ReadonlySet<string> = new Set([
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "deb.debian.org",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
]);

// Download-only: any other method could carry workspace data out through an allowed host (plan section 7).
const PACKAGE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

// The one host where packages mode also allows git's fetch POST.
const GIT_FETCH_HOST = "github.com";

/*
 * Matches the smart-HTTP fetch endpoint /<owner>/<repo>/git-upload-pack, with or without ".git" on the repo. <owner>
 * is a GitHub account name: 1 to 39 letters, digits or hyphens, not starting with a hyphen. <repo> is 1 to 100
 * letters, digits, ".", "_" or "-". The URL parser has already removed "." and ".." segments (also when written as
 * %2e), so neither segment can climb out of the repo.
 */
const GIT_UPLOAD_PACK_PATH = /^\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}\/git-upload-pack$/;

// git sends exactly this media type on every fetch POST, protocol v0, v1 and v2 alike (gitprotocol-http, "Smart
// Service git-upload-pack").
const GIT_UPLOAD_PACK_REQUEST_TYPE = "application/x-git-upload-pack-request";

// Refused in every mode, as the name itself and every name under it: our own zone and workers.dev would let a command
// call our Workers (this one included) from inside.
const REFUSED_ZONES: readonly string[] = ["playdeck.co", "workers.dev", "localhost"];

/*
 * Refused in every mode, as the name itself and every name under it. The BNB Chain rules forbid a wallet session on
 * our server (plan section 7), so nothing in the computer may reach Binance account and wallet hosts or the
 * WalletConnect pairing stack, even in open mode. Reown is WalletConnect's current name, web3modal its connect dialog,
 * and walletconnect.io its explorer and verify hosts.
 */
const WALLET_ZONES: readonly string[] = [
  "binance.com",
  "binance.org",
  "walletconnect.com",
  "walletconnect.org",
  "walletconnect.io",
  "reown.com",
  "web3modal.com",
  "web3modal.org",
];

/*
 * Matches "relay.walletconnect" followed by one or more further labels, as the whole name or under any parent:
 * relay.walletconnect.io, relay.walletconnect.org, eu.relay.walletconnect.com. The leading (^|.) keeps look-alikes such
 * as "myrelay.walletconnect.io" out. Any suffix matches, so "relay.walletconnect.io.example.com" is refused too:
 * fail-closed on purpose.
 */
const WALLET_RELAY_PATTERN = /(?:^|\.)relay\.walletconnect(?:\.[^.]+)+$/;

const WALLET_REFUSAL = "wallet host: BNB Chain rules forbid a wallet session on our server";

/*
 * Matches a dotted-quad IPv4 address and captures its four parts. The WHATWG URL parser rewrites every other IPv4
 * spelling (hex, octal, fewer parts, trailing dot) into this form, so `hostname` never hides one.
 */
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

// Matches one or more dots at the end of a name (an absolute DNS name such as "playdeck.co.").
const TRAILING_DOTS_PATTERN = /\.+$/;

/*
 * IANA IPv4 special-purpose registry (RFC 6890 and updates), multicast 224/4 and reserved 240/4: none of these is a
 * public web host, and some reach Cloudflare or tenant internals (169.254.169.254 is the usual metadata address).
 */
const REFUSED_IPV4_RANGES: ReadonlyArray<readonly [address: string, prefixLength: number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function refuse(reason: string): OutboundDecision {
  return { allowed: false, reason };
}

/** The address as a number, NaN for a dotted quad with a part over 255, null for anything that is not one. */
function parseIPv4(host: string): number | null {
  const match = IPV4_PATTERN.exec(host);
  if (match === null) return null;
  let value = 0;
  for (const part of match.slice(1)) {
    const octet = Number(part);
    if (octet > 255) return Number.NaN;
    value = value * 256 + octet;
  }
  return value;
}

const REFUSED_IPV4_BLOCKS = REFUSED_IPV4_RANGES.map(([base, prefixLength]) => {
  const baseValue = parseIPv4(base);
  if (baseValue === null || Number.isNaN(baseValue)) throw new Error(`bad IPv4 range base ${base}`);
  const blockSize = 2 ** (32 - prefixLength);
  return { block: Math.floor(baseValue / blockSize), blockSize };
});

function isRefusedIPv4(address: number): boolean {
  return REFUSED_IPV4_BLOCKS.some(({ block, blockSize }) => Math.floor(address / blockSize) === block);
}

function isInZone(host: string, zone: string): boolean {
  return host === zone || host.endsWith(`.${zone}`);
}

export function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(TRAILING_DOTS_PATTERN, "");
}

function refuseHost(host: string): OutboundDecision | null {
  if (host === "") return refuse("empty host");
  // There is no IPv6 range table; refusing every literal is the fail-closed choice.
  if (host.startsWith("[")) return refuse("IPv6 literal hosts are refused");
  const address = parseIPv4(host);
  if (address !== null) {
    if (Number.isNaN(address)) return refuse("malformed IPv4 host");
    if (isRefusedIPv4(address)) return refuse("private, loopback or reserved address");
  }
  if (REFUSED_ZONES.some((zone) => isInZone(host, zone))) return refuse("own zone, workers.dev or localhost");
  if (WALLET_ZONES.some((zone) => isInZone(host, zone)) || WALLET_RELAY_PATTERN.test(host)) {
    return refuse(WALLET_REFUSAL);
  }
  return null;
}

/**
 * The part of the policy that holds in every mode: protocol and host. The Outbound handler runs it before it asks the
 * body anything, so a request to a refused host costs no call and is never counted.
 */
export function refuseInEveryMode(url: URL): OutboundDecision | null {
  if (url.protocol !== "http:" && url.protocol !== "https:") return refuse("only http and https are handled");
  return refuseHost(normalizeHost(url.hostname));
}

function isGitPush(url: URL): boolean {
  return (
    // Every value, not the first: a server may honour a later duplicate.
    url.searchParams.getAll("service").includes("git-receive-pack") || url.pathname.endsWith("/git-receive-pack")
  );
}

function mediaTypeOf(contentType: string | null): string {
  if (contentType === null) return "";
  return (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
}

/**
 * The second half of `git clone` and `git fetch`: the client POSTs its wants and haves and GitHub answers with the
 * pack. The body only names commits to download, and GitHub shows no request body to repo owners, so it is not a
 * channel out of the workspace. The first half, GET info/refs?service=git-upload-pack, is a plain download the GET rule
 * allows.
 */
function isGitHubFetchPost(host: string, request: OutboundRequest): boolean {
  return (
    host === GIT_FETCH_HOST &&
    request.url.search === "" &&
    GIT_UPLOAD_PACK_PATH.test(request.url.pathname) &&
    mediaTypeOf(request.contentType) === GIT_UPLOAD_PACK_REQUEST_TYPE
  );
}

function decidePackages(host: string, request: OutboundRequest): OutboundDecision {
  // Checked before the method: the push handshake starts with a GET, and refusing it makes `git push` fail before any
  // upload (measured: services/agents-s0/RESULTS.md row 24).
  if (isGitPush(request.url)) return refuse("git push is refused in packages mode");
  if (!PACKAGE_HOSTS.has(host)) return refuse("host is not on the packages list");
  const method = request.method.toUpperCase();
  if (PACKAGE_METHODS.has(method)) return ALLOW;
  if (method === "POST" && isGitHubFetchPost(host, request)) return ALLOW;
  return refuse("packages mode allows GET and HEAD, and POST only for git fetch from github.com");
}

/**
 * Decides one outbound request from the computer. `url` must be the request's real URL: for HTTPS the intercept
 * matches the TLS server name, but the URL comes from the Host header, which code in the container controls
 * (containers/configuration/outbound-traffic).
 */
export function decideOutbound(mode: NetworkMode, request: OutboundRequest): OutboundDecision {
  const everyMode = refuseInEveryMode(request.url);
  if (everyMode !== null) return everyMode;
  switch (mode) {
    case "off":
      return refuse("network mode is off");
    case "packages":
      return decidePackages(normalizeHost(request.url.hostname), request);
    case "open":
      return ALLOW;
  }
}
