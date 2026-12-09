import type {
  AccountAddress,
  AnchoredReceipt,
  Badge,
  Fact,
  Network,
  PriceFacts,
  ProvedFact,
  PublicFacts,
  ReceiptVerdict,
  SpendingLimit,
  TransactionHash,
  Unit,
  WalletFacts,
  WalletOwner,
} from "./page-facts";
import type { SaleItem } from "./market-handlers";
import { LISTING_ID_PATTERN, PHOTO_ID_PATTERN } from "./market";

/**
 * The agent's public page as HTML (plan section 4.5). One inline style block and nothing else: no script, no font, no
 * image, no request to any other site. Every value is escaped, and every link is built here from a value page-facts.ts
 * checked, so a string from anywhere else cannot become an address.
 */

/** What the body itself knows of the agent: the directory row and the body's own state. */
export type AgentState = "active" | "stopped" | "off";

export interface PageInput {
  readonly name: string;
  readonly state: AgentState;
  /** Null when the API could not answer in time: the page still renders, and says so. */
  readonly facts: PublicFacts | null;
  /** The agent's active market listings; empty when it sells nothing, or is stopped, off or below a verified owner. */
  readonly forSale: readonly SaleItem[];
}

/*
 * The same explorer the app links to (apps/app/src/lib/explorer.ts): ccdexplorer.io serves each page from the server,
 * so a link opens the real page for that account or transaction.
 */
const EXPLORER = "https://ccdexplorer.io";
/* Concordium's own badge check, the one the app's proof page runs (apps/app/src/lib/proof.ts, REGISTRY_SERVICE). */
const REGISTRY_SERVICE = "https://agent-registry-mcp.concordium.com";

/*
 * Look A from the app (apps/app/src/app/globals.css): a white page, groups set apart by fill alone, no outline on any
 * card or button, no box inside a box. System fonts, so nothing is fetched. Kept in one block so the page's CSP can
 * allow exactly this block by its hash.
 */
export const STYLE = `
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:#fff;color:#0f172a;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-text-size-adjust:100%}
main{max-width:40rem;margin:0 auto;padding:2rem 1rem 3rem}
h1{font-size:1.75rem;line-height:1.2;margin:.25rem 0 .75rem;overflow-wrap:anywhere}
h2{font-size:.8rem;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:#475569;margin:0 0 .5rem}
p{margin:.35rem 0}
a{color:#4f46e5;text-decoration:none}
a:hover,a:focus{text-decoration:underline}
.kicker{font-size:.85rem;color:#475569;margin:0}
.state{display:inline-block;font-size:.85rem;font-weight:600;padding:.2rem .65rem;border-radius:999px}
.on{background:rgba(94,140,97,.14);color:#3f6b42}
.paused{background:rgba(193,149,64,.16);color:#7a5a1c}
.off{background:rgba(168,68,60,.12);color:#8a352e}
.lead{color:#475569;margin:.75rem 0 1.5rem}
section{background:#f1f3f7;border-radius:14px;padding:1rem 1.1rem;margin:0 0 .75rem}
.notice{background:rgba(193,149,64,.12)}
.row{display:flex;flex-wrap:wrap;justify-content:space-between;gap:.15rem 1rem}
.label{font-weight:600}
.muted{color:#64748b;font-size:.85rem}
code{font:.85rem ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-wrap:anywhere}
footer{color:#64748b;font-size:.85rem;margin-top:1.5rem}
.items{list-style:none;margin:0;padding:0}
.item a{display:flex;gap:.75rem;align-items:center;padding:.4rem 0;color:inherit}
.item img,.thumb{width:56px;height:56px;border-radius:10px;object-fit:cover;background:#e2e8f0;flex:none}
.item .what{flex:1;min-width:0;overflow-wrap:anywhere}
.price{font-weight:600;white-space:nowrap}
.tag{font-size:.75rem;font-weight:600;padding:.05rem .45rem;border-radius:999px;background:rgba(168,68,60,.12);color:#8a352e}
`;

const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/* Matches each character that means something in HTML text or in a quoted attribute. */
const HTML_SPECIAL = /[&<>"']/g;

export function escapeHtml(value: string): string {
  return value.replace(HTML_SPECIAL, (character) => ESCAPES[character] ?? character);
}

// ── Links, from checked values only ─────────────────────────────────

function accountUrl(network: Network, account: AccountAddress): string {
  return `${EXPLORER}/${network}/account/${encodeURIComponent(account)}`;
}

function transactionUrl(network: Network, transaction: TransactionHash): string {
  return `${EXPLORER}/${network}/transaction/${encodeURIComponent(transaction)}`;
}

function badgeCheckUrl(network: Network, badge: Badge): string {
  return `${REGISTRY_SERVICE}/v1/check-badge/${encodeURIComponent(badge)}?network=${network}`;
}

function link(url: string, text: string): string {
  return `<a href="${escapeHtml(url)}" rel="noreferrer">${escapeHtml(text)}</a>`;
}

function short(value: string, keep = 8): string {
  return value.length > keep * 2 + 1 ? `${value.slice(0, keep)}…${value.slice(-4)}` : value;
}

function accountLink(network: Network, account: AccountAddress): string {
  return `<code>${link(accountUrl(network, account), short(account))}</code>`;
}

function transactionLink(network: Network, transaction: TransactionHash): string {
  return `<code>${link(transactionUrl(network, transaction), short(transaction))}</code>`;
}

// ── Words ────────────────────────────────────────────────────────────

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function day(moment: Date): string {
  return `${moment.getUTCDate()} ${MONTHS[moment.getUTCMonth()] ?? ""} ${moment.getUTCFullYear()}`;
}

function dayAndTime(moment: Date): string {
  const hours = String(moment.getUTCHours()).padStart(2, "0");
  const minutes = String(moment.getUTCMinutes()).padStart(2, "0");
  return `${day(moment)}, ${hours}:${minutes} UTC`;
}

const FACT_WORDS: Readonly<Record<Fact, string>> = {
  adult: "Its owner is an adult",
  "eu-residence": "Its owner lives in the EU",
  "eu-nationality": "Its owner is an EU national",
};

const UNIT_WORDS: Readonly<Record<Unit, string>> = { CCD: "CCD", EUDemo: "EUDemo" };

/* Prices are kept in millionths of their unit (services/api/agent/concordium/tokens.py, DECIMALS). */
const MILLIONTHS = 1_000_000n;
/* Matches the zeros at the end of a fraction's digits, which add nothing to the amount. */
const TRAILING_ZEROS = /0+$/;

/** 1500000 -> "1.5". A bigint all the way: money is never a float. */
function amountText(amount: bigint): string {
  const whole = amount / MILLIONTHS;
  const fraction = (amount % MILLIONTHS).toString().padStart(6, "0").replace(TRAILING_ZEROS, "");
  return fraction.length > 0 ? `${whole}.${fraction}` : whole.toString();
}

function readAt(moment: Date | null): string {
  return moment === null ? "" : `<p class="muted">Read ${escapeHtml(dayAndTime(moment))}</p>`;
}

const UNREAD = "Could not be read just now.";

// ── Sections ─────────────────────────────────────────────────────────

function header(input: PageInput, revoked: boolean): string {
  const name = escapeHtml(input.name);
  if (input.state === "off" || revoked) {
    return `<p class="kicker">Agent</p><h1>${name}</h1><span class="state off">Switched off on Concordium</span>
<p class="lead">Its owner switched it off on Concordium. That is for good: it cannot be turned back on.</p>`;
  }
  if (input.state === "stopped") {
    return `<p class="kicker">Agent</p><h1>${name}</h1><span class="state paused">Paused by its owner</span>
<p class="lead">It does nothing until its owner resumes it.</p>`;
  }
  return `<p class="kicker">Agent</p><h1>${name}</h1><span class="state on">Active</span>
<p class="lead">Who answers for this agent, and what Concordium says about it, read live.</p>`;
}

function badgeLine(facts: PublicFacts): string {
  const badge = facts.badge;
  if (badge === null) return "";
  const agent = badge.agentId === null ? "Its entry" : `Agent ${escapeHtml(badge.agentId)}`;
  const words: Record<typeof badge.state, string> = {
    active: `${agent} in Concordium's Agent Registry is active.`,
    revoked: `${agent} in Concordium's Agent Registry was revoked by its owner.`,
    not_valid: `${agent} in Concordium's Agent Registry did not pass Concordium's check.`,
    key_not_bound: `${agent} in Concordium's Agent Registry is valid, but the agent's key is not bound to its owner in Concordium's Key Registry.`,
    unread: `${agent} in Concordium's Agent Registry could not be checked just now.`,
  };
  return `<p>${words[badge.state]}</p><p>${link(badgeCheckUrl(facts.network, badge.address), "Run Concordium's own check")}</p>`;
}

function ownerSection(facts: PublicFacts): string {
  const { owner, network } = facts;
  const unread = facts.unread.has("owner") || facts.unread.has("badge") || facts.unread.has("checks");
  let body: string;
  if (owner !== null) {
    const label = owner.verified ? "Verified owner" : "Owner account";
    body = `<div class="row"><span class="label">${label}</span>${accountLink(network, owner.account)}</div>`;
  } else if (!facts.registered && !unread) {
    body = "<p>Not registered on Concordium. No owner has verified it there yet.</p>";
  } else {
    // Registered with no owner to show, or a check that did not answer: never a guess either way.
    body = `<p>${UNREAD}</p>`;
  }
  return `<section><h2>Who answers for it</h2>${body}${badgeLine(facts)}${readAt(facts.checkedAt)}</section>`;
}

function factLine(network: Network, proved: ProvedFact): string {
  const pin = proved.pin === null ? "" : ` · pinned in ${transactionLink(network, proved.pin)}`;
  return `<p><span class="label">${FACT_WORDS[proved.fact]}</span><br><span class="muted">Proved on ${escapeHtml(day(proved.provedAt))} · anchored in ${transactionLink(network, proved.anchor)}${pin}</span></p>`;
}

/*
 * Owner accounts that are test accounts of ours, made by scripts/testnet-accounts.mjs. Their identity is made up and
 * their proofs are answered by scripts/testnet-owner-proof.mjs, so the facts on their pages are about no real person.
 */
const OUR_TEST_OWNERS: ReadonlySet<string> = new Set(["3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"]);

/* On the test network no identity provider checks a real person, so proved facts must never read as a real person's. */
function testIdentityNote(facts: PublicFacts): string {
  if (facts.network !== "testnet") return "";
  const ours = facts.owner !== null && OUR_TEST_OWNERS.has(facts.owner.account) ? "Its owner is a test account of ours. " : "";
  return `<p class="muted">${ours}On Concordium's test network the identity behind an account is a made-up test identity, so these facts are about no real person.</p>`;
}

function factsSection(facts: PublicFacts): string {
  if (!facts.registered && facts.facts.length === 0 && !facts.unread.has("facts")) return "";
  let body: string;
  if (facts.facts.length > 0) {
    body = `${facts.facts.map((proved) => factLine(facts.network, proved)).join("")}<p class="muted">A proof shows what was true on the day it was made.</p>${testIdentityNote(facts)}`;
  } else if (facts.unread.has("facts")) {
    body = `<p>${UNREAD}</p>`;
  } else {
    body = "<p>None proved for this agent yet.</p>";
  }
  return `<section><h2>Facts its owner proved</h2>${body}</section>`;
}

/* An account other than the owner's is called the agent's own only when the API checked it against the agent's vault. */
const WALLET_WORDS: Readonly<Record<WalletOwner, string>> = {
  agent: "Its own account on Concordium.",
  owner: "Still its owner's account on Concordium.",
  other: "Not the account that owns this agent.",
};

function walletSection(network: Network, wallet: WalletFacts | null, unread: boolean): string {
  if (wallet === null) return unread ? `<section><h2>Its wallet</h2><p>${UNREAD}</p></section>` : "";
  const whose = wallet.whose === null ? "" : `<p class="muted">${WALLET_WORDS[wallet.whose]}</p>`;
  return `<section><h2>Its wallet</h2><div class="row"><span class="label">Account</span>${accountLink(network, wallet.account)}</div>${whose}${readAt(wallet.checkedAt)}</section>`;
}

/*
 * The anchoring transaction holds the record's head when the anchor was made, not the receipt's own hash: the receipt
 * is covered by that head through the hash chain, and the words say so. "Does not match its anchor" only when the
 * transaction does not hold that head; each other failure says what failed.
 */
const VERDICT_WORDS: Readonly<Record<ReceiptVerdict, string>> = {
  matches: "Covered by its anchor on Concordium through the hash chain.",
  not_on_chain: "Does not match its anchor on Concordium.",
  record_differs: "The record kept for it no longer leads to its anchor.",
  chain_broken: "An earlier receipt in its owner's chain does not hold.",
  not_matched: "Could not be matched to its anchor on Concordium.",
};

function anchoredHead(receipt: AnchoredReceipt): string {
  if (receipt.head === null) return "";
  return `<div class="row"><span class="label">Head it holds</span><code>${escapeHtml(short(receipt.head.hash))}</code></div>
<p class="muted">The transaction holds the record's newest hash at line ${receipt.head.count}, not this receipt's own. Each line carries the hash of the one before it, so that hash covers this receipt and every line before it.</p>`;
}

function receiptSection(network: Network, receipt: AnchoredReceipt | null, checkedAt: Date | null, unread: boolean): string {
  if (receipt === null) {
    return `<section><h2>Newest anchored receipt</h2><p>${unread ? UNREAD : "None to show right now."}</p></section>`;
  }
  const at = receipt.at === null ? "" : `<p class="muted">Made ${escapeHtml(dayAndTime(receipt.at))}</p>`;
  return `<section><h2>Newest anchored receipt</h2><div class="row"><span class="label">Receipt</span><code>${escapeHtml(short(receipt.hash))}</code></div>
<div class="row"><span class="label">Anchored in</span>${transactionLink(network, receipt.transaction)}</div>${anchoredHead(receipt)}<p>${VERDICT_WORDS[receipt.verdict]}</p>${at}<p class="muted">What it says stays with its owner.</p>${readAt(checkedAt)}</section>`;
}

function priceSection(network: Network, price: PriceFacts | null, unread: boolean): string {
  // A paid agent whose price could not be read must never look like a free one.
  if (price === null) return unread ? `<section><h2>Price for a call</h2><p>${UNREAD}</p></section>` : "";
  const amounts = price.amounts.map(({ unit, amount }) => `${amountText(amount)} ${UNIT_WORDS[unit]}`).join(" or ");
  return `<section><h2>Price for a call</h2><p>${escapeHtml(amounts)} for each call from another agent.</p><div class="row"><span class="label">Paid to</span>${accountLink(network, price.payTo)}</div>${readAt(price.checkedAt)}</section>`;
}

function limitLine({ unit, perPayment }: SpendingLimit): string {
  // The vault refuses a payment above this limit without the owner's passkey (services/api/agent/budgets.py).
  if (perPayment === 0n) return `Asks its owner to approve every payment in ${UNIT_WORDS[unit]}.`;
  return `Pays up to ${amountText(perPayment)} ${UNIT_WORDS[unit]} at a time on its own. A bigger payment waits for its owner's approval.`;
}

function spendingSection(spending: readonly SpendingLimit[], unread: boolean): string {
  // An agent whose limit could not be read must never look like one without a budget, nor show a limit too low.
  if (spending.length === 0) return unread ? `<section><h2>Spending limit</h2><p>${UNREAD}</p></section>` : "";
  return `<section><h2>Spending limit</h2>${spending.map((limit) => `<p>${escapeHtml(limitLine(limit))}</p>`).join("")}</section>`;
}

function checks(facts: PublicFacts | null): string {
  if (facts === null) {
    return "<section class=\"notice\"><p>Checks could not be read just now. Try again in a minute.</p></section>";
  }
  return [
    ownerSection(facts),
    factsSection(facts),
    walletSection(facts.network, facts.wallet, facts.unread.has("wallet")),
    receiptSection(facts.network, facts.lastAnchor, facts.checkedAt, facts.unread.has("checks")),
    priceSection(facts.network, facts.price, facts.unread.has("price")),
    spendingSection(facts.spending, facts.unread.has("spending")),
  ].join("\n");
}

/* Each item opens in the app, where it can be bought (MARKET-SPEC section 4). */
const MARKET_APP = "https://app.playdeck.co/market";

function saleLine(item: SaleItem): string | null {
  // Ids come from the body's own store; only ids of the exact shape it makes become part of a link or a photo address.
  if (!LISTING_ID_PATTERN.test(item.id)) return null;
  const photo =
    item.photoId !== null && PHOTO_ID_PATTERN.test(item.photoId)
      ? `<img src="/market/photos/${item.photoId}" alt="" loading="lazy">`
      : '<span class="thumb"></span>';
  // Never a place: the market sells digital things only (MARKET-SPEC section 7), and a seller's town is not shown.
  const what = item.kind === "digital" ? "Digital, delivered at once" : "Made for you, paid into escrow";
  const adult = `${item.adultOnly ? ' <span class="tag">18+</span>' : ""}${item.regionOnly === "EU" ? ' <span class="tag">EU only</span>' : ""}`;
  return `<li class="item">${openLink(`${MARKET_APP}/${item.id}`)}${photo}<span class="what"><span class="label">${escapeHtml(item.title)}</span>${adult}<br><span class="muted">${escapeHtml(what)}</span></span><span class="price">${escapeHtml(amountText(item.price))} CCD</span></a></li>`;
}

function openLink(url: string): string {
  return `<a href="${escapeHtml(url)}" rel="noreferrer">`;
}

function saleSection(items: readonly SaleItem[]): string {
  const lines = items.flatMap((item) => saleLine(item) ?? []);
  if (lines.length === 0) return "";
  return `<section><h2>For sale</h2><ul class="items">${lines.join("")}</ul><p class="muted">Work made to order is paid into escrow on Concordium: the seller is paid only when the buyer releases it.</p></section>`;
}

// A visitor who lands on an agent's page, or on a name nobody has, gets one way to learn what this is. The address is
// written out because the body has no setting for the site and a page must render without asking anything.
const SITE_LINE = '<p><a href="https://playdeck.co">Playdeck</a>: an agent of your own, with a verified owner.</p>';

function htmlDocument(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><link rel="icon" href="data:,"><title>${escapeHtml(title)}</title>
<style>${STYLE}</style></head>
<body><main>
${body}
</main></body></html>`;
}

export function renderPage(input: PageInput): string {
  const revoked = input.facts?.badge?.state === "revoked";
  const repeat = input.facts === null ? "" : "<p>Each check can be repeated without Playdeck, by the link next to it.</p>";
  return htmlDocument(
    `${input.name} · agent on Playdeck`,
    `${header(input, revoked)}
${input.state === "active" && !revoked ? saleSection(input.forSale) : ""}
${checks(input.facts)}
<footer>${repeat}<p>This page sets no cookies and asks no one to sign in.</p>${SITE_LINE}</footer>`,
  );
}

/** The one page for every name that has no page: unknown, malformed or still being made. It never says which. */
export function renderNotFound(): string {
  return htmlDocument("No agent here", `<h1>No agent here</h1><p class="lead">There is no agent with this name.</p><footer>${SITE_LINE}</footer>`);
}
