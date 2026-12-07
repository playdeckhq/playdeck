import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ApiBinding } from "../src/level-source";
import { agentNameFromHost, isOwnHost, servePageForHost, servePublicPage, type PageEnv } from "../src/page";
import { escapeHtml } from "../src/page-html";
import { TEST_API_KEY } from "./fixtures";
import { call, makeAgent, uniqueName, uniqueUser } from "./helpers";

/* Made-up values in the shapes the page accepts: 50 base58 characters for an account, 64 hex for a hash. */
const OWNER = "3kBx1jYUSxk5e9iBx4E5YcHLNpVu2VgWfHxBpD1mWXpbgo8nZZ";
const AGENT_ACCOUNT = "4agentAccountXYZabcdefghijkmnopqrstuvwxyz123456789";
const BADGE = "JyP9YKdMU6vqcwZE7jxPm";
const ANCHOR_TX = "b".repeat(64);
const PROOF_TX = "c".repeat(64);
const RECEIPT_HASH = "a".repeat(64);
const EXPLORER = "https://ccdexplorer.io/testnet";

type Answer = (userId: string) => Response | Promise<Response>;

interface FakeApi {
  readonly api: ApiBinding;
  readonly requests: Request[];
}

/** Stands in for the API behind the binding, answering the public facts route the way services/api does. */
function fakeApi(answer: Answer): FakeApi {
  const requests: Request[] = [];
  return {
    requests,
    api: {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        return answer(new URL(request.url).searchParams.get("user_id") ?? "");
      },
    },
  };
}

/** An API that never answers until the page gives up on it. */
const silentApi: ApiBinding = {
  fetch: (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal) signal.addEventListener("abort", () => reject(signal.reason));
    }),
};

function pageEnv(api: ApiBinding, extra: Partial<Pick<PageEnv, "AGENT_DOMAIN">> = {}): PageEnv {
  return { DIRECTORY: env.DIRECTORY, AGENT_BODY: env.AGENT_BODY, API: api, API_KEY: TEST_API_KEY, ...extra };
}

/** The API's answer for a verified agent with a proved fact, an own wallet and an anchored receipt. */
function facts(userId: string, changes: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    user_id: userId,
    network: "testnet",
    registered: true,
    badge: { address: BADGE, agent_id: "1259", status: "active", check_url: "https://ignored.example/" },
    owner: { account: OWNER, url: "https://ignored.example/", verified: true },
    facts: [
      {
        fact: "adult",
        proved_at: "2026-11-20T10:00:00Z",
        anchor: { transaction: PROOF_TX, url: "https://ignored.example/" },
        pin: null,
      },
    ],
    wallet: { account: AGENT_ACCOUNT, url: "https://ignored.example/", whose: "agent", checked_at: "2026-12-03T10:41:00Z" },
    last_anchor: { hash: RECEIPT_HASH, at: "2026-11-21T09:00:00Z", transaction: ANCHOR_TX, url: "https://ignored.example/", verdict: "matches" },
    price: null,
    unread: [],
    checked_at: "2026-12-03T10:42:00Z",
    ...changes,
  };
}

function answering(changes: Readonly<Record<string, unknown>> = {}): FakeApi {
  return fakeApi((userId) => Response.json(facts(userId, changes)));
}

async function render(name: string, api: ApiBinding = answering().api, timeoutMs?: number): Promise<{ response: Response; html: string }> {
  const response = await servePublicPage(pageEnv(api), name, timeoutMs === undefined ? {} : { timeoutMs });
  return { response, html: await response.text() };
}

// The two addresses written into every page whatever the agent: the empty icon, and the one link to the site. Every
// other link must come from a checked value, which is what the lists below pin.
const FIXED_LINKS: ReadonlySet<string> = new Set(["data:,", "https://playdeck.co"]);

function hrefs(html: string): string[] {
  // Every href attribute's value on the page, in order.
  return [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1] ?? "");
}

async function sha256Base64(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

function expectSafeHeaders(response: Response): void {
  expect(response.headers.get("Set-Cookie")).toBeNull();
  expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  const policy = response.headers.get("Content-Security-Policy") ?? "";
  for (const directive of ["default-src 'none'", "img-src data:", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"]) {
    expect(policy).toContain(directive);
  }
}

describe("the agent's public page", () => {
  it("shows who answers for a live agent, with links built from the checked values only", async () => {
    const { name, userId } = await makeAgent("facts");
    const api = answering();
    const { response, html } = await render(name, api.api);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");
    expectSafeHeaders(response);
    expect(html).toContain(`<h1>${name}</h1>`);
    expect(html).toContain("Active");
    expect(html).toContain("Verified owner");
    expect(html).toContain("Agent 1259 in Concordium's Agent Registry is active.");
    expect(html).toContain("Its owner is an adult");
    expect(html).toContain("Proved on 20 Nov 2026");
    expect(html).toContain("Its own account on Concordium.");
    expect(html).toContain("Covered by its anchor on Concordium through the hash chain.");
    expect(html).not.toContain("Matches its anchor");
    // The API did not say which head the transaction holds, so none is shown.
    expect(html).not.toContain("Head it holds");
    expect(html).toContain("Read 3 Dec 2026, 10:42 UTC");
    expect(html).not.toContain("Price for a call");
    expect(hrefs(html).filter((href) => !FIXED_LINKS.has(href))).toEqual([
      `${EXPLORER}/account/${OWNER}`,
      `https://agent-registry-mcp.concordium.com/v1/check-badge/${BADGE}?network=testnet`,
      `${EXPLORER}/transaction/${PROOF_TX}`,
      `${EXPLORER}/account/${AGENT_ACCOUNT}`,
      `${EXPLORER}/transaction/${ANCHOR_TX}`,
    ]);
    expect(html).not.toContain("ignored.example");
    expect(new TextEncoder().encode(html).length).toBeLessThan(30 * 1024);

    // The body asked with its own key, over the binding, about this agent's owner only.
    expect(api.requests).toHaveLength(1);
    const asked = api.requests[0];
    expect(asked?.headers.get("Authorization")).toBe(`Bearer ${TEST_API_KEY}`);
    expect(asked?.url).toBe(`https://api.internal/internal/agents/public?user_id=${userId}`);
  });

  it("allows its one style block by hash, and loads nothing else", async () => {
    const { name } = await makeAgent();
    const { response, html } = await render(name);
    // Everything between the page's one <style> and its </style>.
    const style = /<style>([\s\S]*)<\/style>/.exec(html)?.[1];
    expect(style).toBeDefined();
    const policy = response.headers.get("Content-Security-Policy") ?? "";
    expect(policy).toContain(`style-src 'sha256-${await sha256Base64(style ?? "")}'`);
    // Any tag or attribute that would run code or fetch something: a script, a stylesheet, a frame, a form, an image.
    expect(html).not.toMatch(/<script|<link rel="stylesheet"|<iframe|<form|<img|src=/i);
  });

  it("shows the door's price only when calls really cost something", async () => {
    const { name } = await makeAgent();
    const priced = answering({
      price: {
        amounts: [
          { unit: "CCD", amount: "1500000" },
          { unit: "EUDemo", amount: "250000" },
        ],
        pay_to: { account: AGENT_ACCOUNT, url: "https://ignored.example/" },
        checked_at: "2026-12-03T10:41:00Z",
      },
    });
    const { html } = await render(name, priced.api);
    expect(html).toContain("1.5 CCD or 0.25 EUDemo for each call from another agent.");
    const { html: free } = await render(name, answering({ price: { amounts: [], pay_to: { account: AGENT_ACCOUNT } } }).api);
    expect(free).not.toContain("Price for a call");
  });

  it("shows the owner's spending limit in each unit, and nothing when there is none", async () => {
    const { name } = await makeAgent();
    const limited = answering({
      spending: [
        { unit: "CCD", per_payment: "50000" },
        { unit: "EUDemo", per_payment: "0" },
      ],
    });
    const { response, html } = await render(name, limited.api);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(html).toContain("Spending limit");
    expect(html).toContain("Pays up to 0.05 CCD at a time on its own. A bigger payment waits for its owner&#39;s approval.");
    expect(html).toContain("Asks its owner to approve every payment in EUDemo.");
    for (const none of [answering({ spending: [] }), answering()]) {
      const { response: plain, html: without } = await render(name, none.api);
      expect(without).not.toContain("Spending limit");
      expect(plain.headers.get("Cache-Control")).toBe("public, max-age=60");
    }
  });

  const brokenLimits: readonly (readonly [string, unknown])[] = [
    ["a number, not digits", [{ unit: "CCD", per_payment: 50000 }]],
    ["a leading zero", [{ unit: "CCD", per_payment: "050000" }]],
    ["a negative amount", [{ unit: "CCD", per_payment: "-1" }]],
    ["more than the cap on a budget", [{ unit: "CCD", per_payment: "1000000001" }]],
    ["an unknown unit", [{ unit: "USD", per_payment: "50000" }]],
    ["a second limit for one unit", [{ unit: "CCD", per_payment: "10" }, { unit: "CCD", per_payment: "500000" }]],
    ["one good limit beside a bad one", [{ unit: "CCD", per_payment: "10" }, { unit: "EUDemo", per_payment: "lots" }]],
    ["not a list", { unit: "CCD", per_payment: "10" }],
    ["null", null],
  ];

  it.each(brokenLimits)("says the spending limit could not be read when it comes with %s, never a lower one", async (_what, spending) => {
    const { name } = await makeAgent();
    const { response, html } = await render(name, answering({ spending }).api);
    expect(response.status).toBe(200);
    // The spending section, then the words in it.
    expect(html).toMatch(/<h2>Spending limit<\/h2><p>Could not be read just now\.<\/p>/);
    expect(html).not.toContain("Pays up to");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=10");
  });

  it("says the spending limit could not be read when the API could not read it", async () => {
    const { name } = await makeAgent();
    const { html } = await render(name, answering({ spending: [], unread: ["spending"] }).api);
    expect(html).toMatch(/<h2>Spending limit<\/h2><p>Could not be read just now\.<\/p>/);
  });

  it("shows a stopped agent as paused by its owner", async () => {
    const { name } = await makeAgent();
    expect((await call("POST", `/internal/agents/${name}/stop`)).status).toBe(200);
    const { response, html } = await render(name);
    expect(response.status).toBe(200);
    expect(html).toContain("Paused by its owner");
    expect(html).not.toContain(">Active<");
  });

  it("still renders an agent that is switched off, with the revoke and Concordium's own check", async () => {
    const { name } = await makeAgent();
    expect((await call("POST", `/internal/agents/${name}/level`, { body: { level: "off" } })).status).toBe(200);
    const revoked = answering({
      badge: { address: BADGE, agent_id: "1259", status: "revoked" },
      owner: { account: OWNER, verified: false },
      wallet: null,
    });
    const { response, html } = await render(name, revoked.api);
    expect(response.status).toBe(200);
    expectSafeHeaders(response);
    expect(html).toContain("Switched off on Concordium");
    expect(html).toContain("Agent 1259 in Concordium's Agent Registry was revoked by its owner.");
    expect(html).toContain(`href="https://agent-registry-mcp.concordium.com/v1/check-badge/${BADGE}?network=testnet"`);
    expect(html).toContain("Owner account");
    expect(html).not.toContain("Verified owner");
  });

  it("shows a revoke the API has seen before the body has", async () => {
    const { name } = await makeAgent();
    const { html } = await render(name, answering({ badge: { address: BADGE, agent_id: "1259", status: "revoked" } }).api);
    expect(html).toContain("Switched off on Concordium");
  });

  it("says the checks could not be read when the API does not answer in time, and keeps that briefly", async () => {
    const { name } = await makeAgent();
    const started = Date.now();
    const { response, html } = await render(name, silentApi, 50);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=10");
    expectSafeHeaders(response);
    expect(html).toContain(`<h1>${name}</h1>`);
    expect(html).toContain("Checks could not be read just now.");
    expect(hrefs(html).filter((href) => !FIXED_LINKS.has(href))).toEqual([]);
  });

  const failures: readonly (readonly [string, Answer])[] = [
    ["an error", () => new Response("oops", { status: 503 })],
    ["a redirect", () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/" } })],
    ["no JSON", () => new Response("<html>", { status: 200 })],
    ["another user's facts", () => Response.json(facts(uniqueUser()))],
    ["an unknown network", (userId) => Response.json(facts(userId, { network: "<b>main</b>" }))],
  ];

  it.each(failures)("falls back when the API answers with %s", async (_what, answer) => {
    const { name } = await makeAgent();
    const { response, html } = await render(name, fakeApi(answer).api);
    expect(response.status).toBe(200);
    expect(html).toContain("Checks could not be read just now.");
    expect(html).not.toContain("Verified owner");
  });

  it("names a part the API could not read instead of guessing", async () => {
    const { name } = await makeAgent();
    const { html } = await render(name, answering({ wallet: null, facts: [], unread: ["wallet", "facts"] }).api);
    // Each place the page says a part could not be read.
    expect(html.match(/Could not be read just now\./g)).toHaveLength(2);
  });

  it("never shows a paid agent whose price could not be read as a free one", async () => {
    const { name } = await makeAgent();
    const { html } = await render(name, answering({ price: null, unread: ["price"] }).api);
    // The price section, then the words in it.
    expect(html).toMatch(/<h2>Price for a call<\/h2><p>Could not be read just now\.<\/p>/);
  });

  it("keeps a page with a part that could not be read only briefly", async () => {
    const { name } = await makeAgent();
    const { response } = await render(name, answering({ wallet: null, unread: ["wallet"] }).api);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=10");
  });

  it("says the newest receipt could not be read when the checks were not, instead of saying there is none", async () => {
    const { name } = await makeAgent();
    const { html } = await render(name, answering({ owner: null, last_anchor: null, unread: ["checks", "owner"] }).api);
    // The receipt section, then the words in it.
    expect(html).toMatch(/<h2>Newest anchored receipt<\/h2><p>Could not be read just now\.<\/p>/);
    expect(html).not.toContain("None to show right now.");
  });

  const verdicts: readonly (readonly [string, string])[] = [
    ["not_on_chain", "Does not match its anchor on Concordium."],
    ["record_differs", "The record kept for it no longer leads to its anchor."],
    ["chain_broken", "An earlier receipt in its owner's chain does not hold."],
    ["not_matched", "Could not be matched to its anchor on Concordium."],
  ];

  it.each(verdicts)("says what failed for a receipt whose check found %s", async (verdict, words) => {
    const { name } = await makeAgent();
    const lastAnchor = { hash: RECEIPT_HASH, at: "2026-11-21T09:00:00Z", transaction: ANCHOR_TX, verdict };
    const { html } = await render(name, answering({ last_anchor: lastAnchor }).api);
    expect(html).toContain(words);
    if (verdict !== "not_on_chain") expect(html).not.toContain("Does not match its anchor");
  });

  it("shows the head the anchoring transaction holds, and that the receipt is covered by it through the chain", async () => {
    const { name } = await makeAgent();
    const head = "f".repeat(64);
    const lastAnchor = { hash: RECEIPT_HASH, at: "2026-11-21T09:00:00Z", transaction: ANCHOR_TX, head, count: 41, verdict: "matches" };
    const { html } = await render(name, answering({ last_anchor: lastAnchor }).api);
    expect(html).toContain(`<span class="label">Head it holds</span><code>ffffffff…ffff</code>`);
    expect(html).toContain("the record's newest hash at line 41, not this receipt's own");

    // A head without a usable count, or a count without a head, is not shown as what the chain holds.
    for (const changes of [{ count: 0 }, { count: "41" }, { count: 1.5 }, { head: "F".repeat(64) }, { head: undefined }]) {
      const { html: partial } = await render(name, answering({ last_anchor: { ...lastAnchor, ...changes } }).api);
      expect(partial).not.toContain("Head it holds");
      expect(partial).toContain("Covered by its anchor on Concordium through the hash chain.");
    }
  });

  it("says under the facts that a test network identity is made up, and names a test owner of ours", async () => {
    const { name } = await makeAgent();
    const note = "On Concordium's test network the identity behind an account is a made-up test identity, so these facts are about no real person.";
    const { html } = await render(name);
    expect(html).toContain(note);
    expect(html).not.toContain("test account of ours");

    const ours = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s";
    const { html: oursHtml } = await render(name, answering({ owner: { account: ours, verified: true } }).api);
    expect(oursHtml).toContain(`Its owner is a test account of ours. ${note}`);

    const { html: mainnet } = await render(name, answering({ network: "mainnet" }).api);
    expect(mainnet).not.toContain("test identity");
    const { html: noFacts } = await render(name, answering({ facts: [] }).api);
    expect(noFacts).not.toContain("test identity");
  });

  it("leaves out a receipt without a verdict instead of guessing one", async () => {
    const { name } = await makeAgent();
    const { html } = await render(name, answering({ last_anchor: { hash: RECEIPT_HASH, transaction: ANCHOR_TX, sound: true } }).api);
    expect(html).not.toContain(`${EXPLORER}/transaction/${ANCHOR_TX}`);
    expect(html).toContain("None to show right now.");
  });

  it("does not blame Concordium's check when only the key binding names another owner", async () => {
    const { name } = await makeAgent();
    const { html } = await render(name, answering({ badge: { address: BADGE, agent_id: "1259", status: "key_not_bound" } }).api);
    expect(html).toContain("Agent 1259 in Concordium's Agent Registry is valid, but the agent's key is not bound to its owner");
    expect(html).not.toContain("did not pass Concordium's check");
  });

  it("calls a wallet the agent's own only when the API checked it was", async () => {
    const { name } = await makeAgent();
    const wallet = { account: AGENT_ACCOUNT, checked_at: "2026-12-03T10:41:00Z" };
    const { html: other } = await render(name, answering({ wallet: { ...wallet, whose: "other" } }).api);
    expect(other).toContain("Not the account that owns this agent.");
    expect(other).not.toContain("Its own account");
    const { html: owners } = await render(name, answering({ wallet: { ...wallet, whose: "owner" } }).api);
    expect(owners).toContain("Still its owner's account on Concordium.");
    // The old answer's boolean is not taken for a claim either way.
    const { html: unknown } = await render(name, answering({ wallet: { ...wallet, own: true } }).api);
    expect(unknown).toContain(`${EXPLORER}/account/${AGENT_ACCOUNT}`);
    expect(unknown).not.toContain("Its own account");
    expect(unknown).not.toContain("owner's account");
  });

  it("says plainly when the owner is not registered on Concordium", async () => {
    const { name } = await makeAgent();
    const unregistered = answering({ registered: false, badge: null, owner: null, facts: [], wallet: null, last_anchor: null });
    const { html } = await render(name, unregistered.api);
    expect(html).toContain("Not registered on Concordium.");
    expect(html).not.toContain("Facts its owner proved");
  });

  it("escapes every value, and a script-like value never reaches the page", async () => {
    const { name } = await makeAgent();
    const script = '<script>alert("x")</script>';
    const hostile = answering({
      badge: { address: script, agent_id: script, status: "active" },
      owner: { account: `javascript:${script}`, verified: true },
      facts: [{ fact: script, proved_at: script, anchor: { transaction: script } }],
      wallet: { account: script, whose: "agent" },
      last_anchor: { hash: script, at: script, transaction: script, verdict: "matches" },
      price: { amounts: [{ unit: script, amount: script }], pay_to: { account: script } },
      spending: [{ unit: script, per_payment: script }],
      unread: [script],
      checked_at: script,
    });
    const { response, html } = await render(name, hostile.api);
    expect(response.status).toBe(200);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("alert");
    expect(escapeHtml(`<a href="x" onclick='y'>&`)).toBe("&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;");
  });

  it("never makes a link of a value without the right shape", async () => {
    const { name } = await makeAgent();
    const badTransaction = "B".repeat(64);
    const shortTransaction = "b".repeat(63);
    const badAccount = `${OWNER.slice(0, 49)}0`;
    const bad = answering({
      owner: { account: badAccount, verified: true },
      facts: [
        { fact: "adult", proved_at: "2026-11-20T10:00:00Z", anchor: { transaction: badTransaction } },
        { fact: "eu-residence", proved_at: "2026-11-20T10:00:00Z", anchor: { transaction: `${ANCHOR_TX}\n` } },
      ],
      wallet: { account: `${AGENT_ACCOUNT}x`, whose: "agent" },
      last_anchor: { hash: RECEIPT_HASH, transaction: shortTransaction, verdict: "matches" },
      badge: { address: "not a badge!", agent_id: "1259", status: "active" },
    });
    const { html } = await render(name, bad.api);
    for (const value of [badTransaction, shortTransaction, badAccount, `${AGENT_ACCOUNT}x`, "not a badge!"]) {
      expect(html).not.toContain(value);
    }
    expect(hrefs(html).filter((href) => !FIXED_LINKS.has(href))).toEqual([]);
  });
});

describe("names without a page", () => {
  async function notFound(name: string): Promise<{ status: number; body: string; headers: [string, string][] }> {
    const { response, html } = await render(name);
    expectSafeHeaders(response);
    return { status: response.status, body: html, headers: [...response.headers.entries()] };
  }

  it("answers unknown, malformed and half-made names with one identical 404", async () => {
    const creating = uniqueName();
    const at = new Date().toISOString();
    await env.DIRECTORY.prepare("INSERT INTO agents (name, user_id, state, created_at, updated_at) VALUES (?1, ?2, 'creating', ?3, ?3)")
      .bind(creating, uniqueUser(), at)
      .run();
    const unknown = await notFound(uniqueName());
    expect(unknown.status).toBe(404);
    expect(unknown.body).toContain("No agent here");
    expect(hrefs(unknown.body).filter((href) => href !== "data:,")).toEqual(["https://playdeck.co"]);
    for (const name of [creating, "Ada", "a", "x--y", "%2e%2e", "<script>alert(1)</script>", ""]) {
      expect(await notFound(name)).toEqual(unknown);
    }
  });

  it("never asks the API about a name without a page", async () => {
    const api = answering();
    await render(uniqueName(), api.api);
    await render("<b>", api.api);
    expect(api.requests).toHaveLength(0);
  });
});

describe("the agent's own hostname", () => {
  const domain = "agents.example";

  it("takes one well-formed label under the agent domain, and nothing deeper", () => {
    expect(agentNameFromHost("ada.agents.example", domain)).toBe("ada");
    expect(agentNameFromHost("ADA.Agents.Example", domain)).toBe("ada");
    expect(agentNameFromHost("a.b.agents.example", domain)).toBeNull();
    expect(agentNameFromHost("agents.example", domain)).toBeNull();
    expect(agentNameFromHost("ada.agents.example.evil.test", domain)).toBeNull();
    expect(agentNameFromHost("adaagents.example", domain)).toBeNull();
    expect(agentNameFromHost("x--y.agents.example", domain)).toBeNull();
    expect(agentNameFromHost("ada.agents.example", undefined)).toBeNull();
    expect(agentNameFromHost("ada.agents.example", "")).toBeNull();
  });

  it("serves the page at / and nothing else under the agent domain", async () => {
    const { name } = await makeAgent();
    const api = answering();
    const withDomain = pageEnv(api.api, { AGENT_DOMAIN: domain });

    const page = await servePageForHost(new Request(`https://${name}.${domain}/`), withDomain);
    expect(page?.status).toBe(200);
    expect(await page?.text()).toContain(`<h1>${name}</h1>`);

    for (const request of [
      new Request(`https://${name}.${domain}/internal/agents`),
      new Request(`https://${name}.${domain}/health`),
      new Request(`https://${name}.${domain}/`, { method: "POST" }),
      new Request(`https://a.b.${domain}/`),
    ]) {
      const answer = await servePageForHost(request, withDomain);
      expect(answer?.status).toBe(404);
    }
  });

  it("answers HEAD / like GET / with the same headers and no body", async () => {
    const { name } = await makeAgent();
    const withDomain = pageEnv(answering().api, { AGENT_DOMAIN: domain });
    const get = await servePageForHost(new Request(`https://${name}.${domain}/`), withDomain);
    const head = await servePageForHost(new Request(`https://${name}.${domain}/`, { method: "HEAD" }), withDomain);
    expect(head?.status).toBe(200);
    expect(await head?.text()).toBe("");
    expect([...(head?.headers.entries() ?? [])]).toEqual([...(get?.headers.entries() ?? [])]);

    const missing = await servePageForHost(new Request(`https://${uniqueName()}.${domain}/`, { method: "HEAD" }), withDomain);
    expect(missing?.status).toBe(404);
    expect(await missing?.text()).toBe("");
  });

  it("sends plain http to https before reading anything, and marks every https answer with HSTS", async () => {
    const { name } = await makeAgent();
    const api = answering();
    const withDomain = pageEnv(api.api, { AGENT_DOMAIN: domain });

    for (const path of ["/", "/health?x=1"]) {
      const moved = await servePageForHost(new Request(`http://${name}.${domain}${path}`), withDomain);
      expect(moved?.status).toBe(301);
      expect(moved?.headers.get("Location")).toBe(`https://${name}.${domain}${path}`);
    }
    expect(api.requests).toHaveLength(0);

    const page = await servePageForHost(new Request(`https://${name}.${domain}/`), withDomain);
    const missing = await servePageForHost(new Request(`https://${name}.${domain}/health`), withDomain);
    for (const answer of [page, missing]) {
      expect(answer?.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
    }
    expectSafeHeaders(page ?? new Response());
    // The route table's own pages, on the Worker's own address, are left as they were.
    const { response } = await render(name);
    expect(response.headers.get("Strict-Transport-Security")).toBeNull();
  });

  it("answers a failure behind an agent host with the route table's 500, never an uncaught error", async () => {
    // A directory that fails on every use, as D1 does in an outage.
    const brokenDirectory = new Proxy(env.DIRECTORY, {
      get() {
        throw new Error("D1 is down");
      },
    });
    const broken = { ...pageEnv(answering().api, { AGENT_DOMAIN: domain }), DIRECTORY: brokenDirectory };
    const page = servePageForHost(new Request(`https://ada.${domain}/`), broken);
    expect(page).not.toBeNull();
    const answer = await page;
    expect(answer?.status).toBe(500);
    expect(await answer?.json()).toEqual({ error: "internal" });
  });

  it("knows our own hosts under the agent domain, so the wildcard route never answers for them", () => {
    for (const own of ["app", "api", "gate", "www", "mail", "APP"]) {
      expect(isOwnHost(`${own}.${domain}`, domain)).toBe(true);
    }
    // An agent's host, the apex, a deeper host, another domain, and no agent domain at all are not ours to pass on.
    expect(isOwnHost(`ada.${domain}`, domain)).toBe(false);
    expect(isOwnHost(domain, domain)).toBe(false);
    expect(isOwnHost(`x.app.${domain}`, domain)).toBe(false);
    expect(isOwnHost("app.elsewhere.example", domain)).toBe(false);
    expect(isOwnHost(`app.${domain}`, undefined)).toBe(false);
    expect(isOwnHost(`app.${domain}`, "")).toBe(false);
  });

  it("leaves every other host to the route table", () => {
    const api = answering();
    expect(servePageForHost(new Request("https://playdeck-agents.example.workers.dev/p/ada"), pageEnv(api.api, { AGENT_DOMAIN: domain }))).toBeNull();
    expect(servePageForHost(new Request(`https://${domain}/`), pageEnv(api.api, { AGENT_DOMAIN: domain }))).toBeNull();
    expect(servePageForHost(new Request("https://ada.agents.example/"), pageEnv(api.api))).toBeNull();
  });
});
