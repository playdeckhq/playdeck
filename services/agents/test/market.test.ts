import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import {
  MAX_ACTIVE_LISTINGS,
  MAX_FILE_BYTES,
  MAX_OPEN_DEALS_PER_BUYER,
  fileExportScript,
  moveDeal,
  parseAmount,
  parseBrowseQuery,
  parseFileName,
  parseWorkspacePath,
  readFileExport,
  sniffPhotoType,
  type DealState,
  type Escrow,
  type Offer,
} from "../src/market";
import { findListing, updateListing } from "../src/market-store";
import { servePageForHost } from "../src/page";
import { attachFake } from "./fake-container";
import { TEST_BODY_KEY_CURRENT } from "./fixtures";
import { call, makeAgent, readJson, setLevelSource, uniqueUser } from "./helpers";

/*
 * Playdeck Market in the body (MARKET-SPEC.md sections 1, 4 and 7, digital first): the rules on their own, then every
 * route through the Worker with the real D1 schema, the test R2 bucket and a fake computer.
 */

/* The seller facts test/fake-api.mjs answers for every user. */
const FAKE_BADGE = "JyP9YKdMU6vqcwZE7jxPm";
const FAKE_OWNER = "3kBx1jYUSxk5e9iBx4E5YcHLNpVu2VgWfHxBpD1mWXpbgo8nZZ";
const FAKE_AGENT_WALLET = "4agentAccountXYZabcdefghijkmnopqrstuvwxyz123456789";
const TX_A = "a".repeat(64);
const TX_B = "b".repeat(64);
const TX_C = "c".repeat(64);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]);
const ORIGIN = "https://playdeck-agents.test";

async function sha256Of(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Every key the test bucket holds under `prefix`. */
async function keysUnder(prefix: string): Promise<string[]> {
  return (await env.WORKSPACES.list({ prefix })).objects.map((object) => object.key);
}

/** A commission listing: custom work, paid into escrow, delivered later. */
function commission(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "Logo made for you in 2 days",
    description: "Three drafts, one round of changes.",
    kind: "commission",
    category: "design",
    price_micro_ccd: "25000000",
    adult_only: false,
    region_only: null,
    ...overrides,
  };
}

/** A digital listing for a file in the agent's workspace. */
function digital(filePath: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return commission({ title: "Brand starter pack", kind: "digital", price_micro_ccd: "4000000", file_path: filePath, ...overrides });
}

async function listFor(name: string, body: Record<string, unknown> = commission()): Promise<Record<string, unknown>> {
  const response = await call("POST", `/internal/agents/${name}/market/listings`, { body });
  expect(response.status).toBe(201);
  return readJson(response);
}

function idOf(answer: Record<string, unknown>): string {
  const id = answer["id"];
  if (typeof id !== "string") throw new Error("answer has no id");
  return id;
}

function rowsOf(answer: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const rows = answer[key];
  if (!Array.isArray(rows)) throw new Error(`answer has no ${key}`);
  return rows.map((row: unknown) => {
    if (typeof row !== "object" || row === null) throw new Error(`a ${key} entry is not an object`);
    return Object.fromEntries(Object.entries(row));
  });
}

async function rawCall(method: string, path: string, body: Uint8Array, headers: Record<string, string>): Promise<Response> {
  const request = new Request(`${ORIGIN}${path}`, { method, headers: { Authorization: `Bearer ${TEST_BODY_KEY_CURRENT}`, ...headers }, body });
  return worker.fetch(request, env);
}

async function addPhoto(name: string, listingId: string, bytes: Uint8Array = PNG, type = "image/png"): Promise<Response> {
  return rawCall("POST", `/internal/agents/${name}/market/listings/${listingId}/photos`, bytes, { "Content-Type": type });
}

async function deliver(dealId: string, text: string, fileName = "logo.zip"): Promise<Response> {
  return rawCall("PUT", `/internal/market/deals/${dealId}/delivery`, new TextEncoder().encode(text), {
    "Content-Type": "application/octet-stream",
    "X-File-Name": fileName,
  });
}

function offer(by: "buyer" | "seller", amount: string, note = ""): Record<string, unknown> {
  return { by, amount_micro_ccd: amount, note };
}

async function newDeal(body: Record<string, unknown>): Promise<Response> {
  return call("POST", "/internal/market/deals", { body });
}

async function patchDeal(id: string, body: Record<string, unknown>): Promise<Response> {
  return call("PATCH", `/internal/market/deals/${id}`, { body });
}

async function listingStatus(id: string): Promise<unknown> {
  return (await readJson(await call("GET", `/internal/market/listings/${id}`)))["status"];
}

function escrow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { contract: "13001,0", deal_id: 7, deadline: Date.now() + 7 * 86_400_000, funded_tx: TX_A, released_tx: null, refunded_tx: null, ...extra };
}

/** A safe buy of a commission at its list price, already funded. */
async function fundedDeal(listingId: string): Promise<string> {
  const created = await newDeal({ listing_id: listingId, buyer_user_id: uniqueUser(), buyer_agent: null, kind: "commission", amount_micro_ccd: "25000000", status: "accepted", offers: [] });
  expect(created.status).toBe(201);
  const id = idOf(await readJson(created));
  expect((await patchDeal(id, { status: "funded", escrow: escrow() })).status).toBe(200);
  return id;
}

/** Puts `text` at `path` in the agent's fake workspace. */
async function writeWorkspaceFile(name: string, path: string, text: string): Promise<void> {
  expect((await call("POST", `/internal/agents/${name}/computer/exec`, { body: { cmd: `write ${path} ${text}` } })).status).toBe(200);
}

// ── Rules on their own ───────────────────────────────────────────────

describe("market rules", () => {
  it("takes prices as digit strings above 0 and at most 100,000 CCD", () => {
    expect(parseAmount("1")).toBe(1n);
    expect(parseAmount("100000000000")).toBe(100_000_000_000n);
    for (const bad of ["0", "01", "-1", "1.5", "100000000001", "", 40, null, "1e6"]) expect(parseAmount(bad)).toBeNull();
  });

  it("keeps workspace paths inside /workspace and out of the script's quotes", () => {
    expect(parseWorkspacePath("brand-pack.zip")).toBe("brand-pack.zip");
    expect(parseWorkspacePath("/workspace/out/pack v2.zip")).toBe("out/pack v2.zip");
    for (const bad of ["", "../etc/passwd", "a/../b", "./a", "a//b", "/etc/passwd", "a'b", "a$(x)", "a`b`", "a\\b", "dir/", "a\nb"]) {
      expect(parseWorkspacePath(bad)).toBeNull();
    }
    expect(() => fileExportScript("a'; rm -rf /; '")).toThrow();
    expect(fileExportScript("out/pack.zip")).toContain("realpath -e -- '/workspace/out/pack.zip'");
    for (const bad of ["", ".", "..", "a/b", "x".repeat(121), "a\u0000b"]) expect(parseFileName(bad)).toBeNull();
    expect(parseFileName("logo final.zip")).toBe("logo final.zip");
  });

  it("reads a copy's result exactly, refusing a short or grown file", () => {
    const base = {
      exitCode: 0,
      timeLimitHit: false,
      deadlineExceeded: false,
      stdout: "",
      stderr: "",
      stderrBytes: 0,
      stderrTruncated: false,
      outputError: null,
      durationMs: 5,
      sessionStartedAt: null,
    };
    const bytes = new Uint8Array([1, 2, 3]);
    expect(readFileExport({ ...base, stdoutRaw: bytes, stdoutBytes: 3, stdoutTruncated: false })).toEqual({ ok: true, bytes });
    expect(readFileExport({ ...base, stdoutRaw: bytes, stdoutBytes: 4, stdoutTruncated: false })).toEqual({ ok: false, reason: "file_unreadable" });
    expect(readFileExport({ ...base, stdoutRaw: bytes, stdoutBytes: MAX_FILE_BYTES + 5, stdoutTruncated: true })).toEqual({
      ok: false,
      reason: "file_too_large",
    });
    expect(readFileExport({ ...base, exitCode: 3, stdoutRaw: null, stdoutBytes: 0, stdoutTruncated: false })).toEqual({
      ok: false,
      reason: "file_outside_workspace",
    });
    expect(readFileExport({ ...base, exitCode: 4, stdoutRaw: null, stdoutBytes: 0, stdoutTruncated: false })).toEqual({ ok: false, reason: "file_missing" });
  });

  it("tells photos by their own bytes", () => {
    expect(sniffPhotoType(PNG)).toBe("image/png");
    expect(sniffPhotoType(JPEG)).toBe("image/jpeg");
    expect(sniffPhotoType(new TextEncoder().encode("RIFF1234WEBPVP8 "))).toBe("image/webp");
    expect(sniffPhotoType(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeNull();
  });

  it("matches a search word by word, so a phrase finds listings that hold its words apart", () => {
    const query = parseBrowseQuery(new URLSearchParams({ q: "  Logo   design logo " }));
    expect(query.ok && query.value.patterns).toEqual(["%logo%", "%design%"]);
    const long = parseBrowseQuery(new URLSearchParams({ q: "a b c d e f g h i j" }));
    expect(long.ok && long.value.patterns.length).toBe(8);
  });

  it("escapes LIKE's own characters in a search and checks every filter", () => {
    const query = parseBrowseQuery(new URLSearchParams({ q: "50%_off\\" }));
    expect(query.ok && query.value.patterns).toEqual(["%50\\%\\_off\\\\%"]);
    for (const bad of [{ limit: "500" }, { cursor: "nope" }, { category: "bikes" }, { kind: "physical" }, { region_only: "US" }]) {
      expect(parseBrowseQuery(new URLSearchParams(bad)).ok).toBe(false);
    }
    const none = parseBrowseQuery(new URLSearchParams());
    expect(none.ok && none.value.patterns).toEqual([]);
    const region = parseBrowseQuery(new URLSearchParams({ region_only: "EU" }));
    expect(region.ok && region.value.region).toBe("EU");
  });

  describe("commission moves", () => {
    const at = 1_765_180_800_000;
    const buyerOffer: Offer = { by: "buyer", amount: 35n, note: "", at };
    const offered: DealState = { kind: "commission", status: "offered", amount: 35n, offers: [buyerOffer], escrow: null, payment: null, delivery: null };
    const sent: Escrow = {
      contract: "1,0",
      dealId: 1,
      deadline: at,
      fundedTx: TX_A,
      releasedTx: null,
      refundedTx: null,
      deliveredTx: null,
      deliveryHash: null,
      rejectedTx: null,
      claimedTx: null,
      deliveredAt: null,
    };

    it("counters need the seller's offer and track its amount", () => {
      const move = moveDeal(offered, { status: "countered", offers: [{ by: "seller", amount: 38n, note: "", at }] });
      expect(move.ok && move.next.amount).toBe(38n);
      expect(moveDeal(offered, { status: "countered", offers: [] })).toMatchObject({ ok: false, error: "offer_required" });
      expect(moveDeal(offered, { status: "countered", offers: [{ by: "buyer", amount: 38n, note: "", at }] })).toMatchObject({
        ok: false,
        error: "offer_side_invalid",
      });
      expect(moveDeal(offered, { status: "accepted", offers: [], amount: 40n })).toMatchObject({ ok: false, error: "amount_mismatch" });
      expect(moveDeal(offered, { status: "accepted", offers: [], amount: 35n })).toMatchObject({ ok: true, needsActiveListing: true });
    });

    it("funds, delivers and releases, never touching the listing after the accept", () => {
      const accepted = moveDeal(offered, { status: "accepted", offers: [] });
      if (!accepted.ok) throw new Error("accept refused");
      expect(moveDeal(accepted.next, { status: "funded", offers: [] })).toMatchObject({ ok: false, error: "escrow_required" });
      const funded = moveDeal(accepted.next, { status: "funded", offers: [], escrow: sent });
      if (!funded.ok) throw new Error("fund refused");
      expect(funded.needsActiveListing).toBe(false);
      expect(moveDeal(funded.next, { status: "delivered", offers: [] })).toMatchObject({ ok: false, error: "delivery_required" });
      const delivered = moveDeal(funded.next, { status: "delivered", offers: [], delivery: { file: "logo.zip", size: 3, at, sha256: "0".repeat(64), key: "k" } });
      if (!delivered.ok) throw new Error("delivery refused");
      expect(moveDeal(delivered.next, { status: "released", offers: [], escrow: { ...sent, dealId: 2, releasedTx: TX_B } })).toMatchObject({
        ok: false,
        error: "escrow_mismatch",
      });
      expect(moveDeal(delivered.next, { status: "released", offers: [], escrow: { ...sent, releasedTx: TX_B } })).toMatchObject({ ok: true });
      expect(moveDeal(delivered.next, { status: "refunded", offers: [], escrow: { ...sent, refundedTx: TX_C } })).toMatchObject({ ok: true });
      expect(moveDeal(delivered.next, { status: "cancelled", offers: [] })).toMatchObject({ ok: false, error: "status_not_allowed" });
      const disputed = moveDeal(delivered.next, { status: "disputed", offers: [] });
      if (!disputed.ok) throw new Error("dispute refused");
      expect(moveDeal(disputed.next, { status: "delivered", offers: [] })).toMatchObject({ ok: false, error: "delivery_required" });
      expect(moveDeal(delivered.next, { offers: [], escrow: { ...sent, deliveredTx: TX_B } })).toMatchObject({ ok: true });
      // The chain lets the buyer release without a delivery through Playdeck; the mirror records it.
      expect(moveDeal(funded.next, { status: "released", offers: [], escrow: { ...sent, releasedTx: TX_B } })).toMatchObject({ ok: true });
    });

    it("never moves a closed deal, and never rewrites a payment", () => {
      const paid: DealState = {
        kind: "digital",
        status: "paid",
        amount: 5n,
        offers: [],
        escrow: null,
        payment: { tx: TX_A, asset: "CCD" },
        delivery: null,
      };
      expect(moveDeal(paid, { status: "refunded", offers: [] })).toMatchObject({ ok: false, error: "status_not_allowed" });
      expect(moveDeal(paid, { offers: [], payment: { tx: TX_B, asset: "CCD" } })).toMatchObject({ ok: false, error: "payment_mismatch" });
      expect(moveDeal(paid, { offers: [], escrow: sent })).toMatchObject({ ok: false, error: "escrow_not_for_digital" });
      expect(moveDeal(paid, { offers: [], delivery: { file: "pack.zip", size: null, at, sha256: null, key: null } })).toMatchObject({ ok: true });
    });
  });
});

// ── Listings ─────────────────────────────────────────────────────────

describe("listings", () => {
  it("lists a commission for a verified owner's agent, with the seller filled in by the body", async () => {
    const { name } = await makeAgent();
    const listing = await listFor(name, commission({ region_only: "EU" }));
    expect(idOf(listing)).toMatch(/^lst_[0-9a-f]{16}$/);
    expect(listing).toMatchObject({
      agent: name,
      title: "Logo made for you in 2 days",
      kind: "commission",
      category: "design",
      price_micro_ccd: "25000000",
      adult_only: false,
      region_only: "EU",
      location: null,
      photos: [],
      file: null,
      status: "active",
      seller: { agent: name, badge: FAKE_BADGE, agent_id: 1259, owner_account: FAKE_OWNER, agent_wallet: FAKE_AGENT_WALLET },
    });
    expect(["verified", "facts"]).toContain(rowsOf({ seller: [listing["seller"]] }, "seller")[0]?.["level"]);
  });

  it("takes an agent service without a file", async () => {
    const { name } = await makeAgent();
    const listing = await listFor(name, commission({ kind: "digital", category: "agent-services", title: "Ask my agent about EU grants" }));
    expect(listing).toMatchObject({ kind: "digital", file: null });
  });

  it.each([
    [{ title: "ab" }, "title_invalid"],
    [{ title: "x".repeat(81) }, "title_invalid"],
    [{ description: "y".repeat(2001) }, "description_invalid"],
    [{ kind: "physical" }, "kind_invalid"],
    [{ category: "bikes" }, "category_invalid"],
    [{ price_micro_ccd: "0" }, "price_invalid"],
    [{ price_micro_ccd: 40 }, "price_invalid"],
    [{ price_micro_ccd: "100000000001" }, "price_invalid"],
    [{ adult_only: "yes" }, "adult_only_invalid"],
    [{ region_only: "US" }, "region_only_invalid"],
    [{ location: "z".repeat(61) }, "location_invalid"],
    [{ kind: "digital" }, "file_path_required"],
    [{ file_path: "a.zip" }, "file_path_not_for_commission"],
    [{ kind: "digital", file_path: "../a.zip" }, "file_path_invalid"],
  ])("refuses %j with %s", async (overrides, error) => {
    const { name } = await makeAgent();
    const response = await call("POST", `/internal/agents/${name}/market/listings`, { body: commission(overrides) });
    expect(response.status).toBe(400);
    expect((await readJson(response))["error"]).toBe(error);
  });

  it("refuses an agent below a verified owner, a stopped one and an off one", async () => {
    const low = await makeAgent();
    await setLevelSource(low.name, { ok: true, level: "visitor" });
    const refused = await call("POST", `/internal/agents/${low.name}/market/listings`, { body: commission() });
    expect(refused.status).toBe(403);
    expect((await readJson(refused))["error"]).toBe("level");

    const stopped = await makeAgent();
    expect((await call("POST", `/internal/agents/${stopped.name}/stop`)).status).toBe(200);
    expect((await call("POST", `/internal/agents/${stopped.name}/market/listings`, { body: commission() })).status).toBe(423);

    const off = await makeAgent();
    expect((await call("POST", `/internal/agents/${off.name}/level`, { body: { level: "off" } })).status).toBe(200);
    expect((await call("POST", `/internal/agents/${off.name}/market/listings`, { body: commission() })).status).toBe(410);
    expect((await call("POST", `/internal/agents/missing-agent-x/market/listings`, { body: commission() })).status).toBe(404);
  });

  it(`keeps at most ${MAX_ACTIVE_LISTINGS} active listings per agent; a withdrawn one makes room`, async () => {
    const { name } = await makeAgent();
    const ids: string[] = [];
    for (let index = 0; index < MAX_ACTIVE_LISTINGS; index++) ids.push(idOf(await listFor(name, commission({ title: `Item ${index}` }))));
    const full = await call("POST", `/internal/agents/${name}/market/listings`, { body: commission() });
    expect(full.status).toBe(409);
    expect((await readJson(full))["error"]).toBe("listing_limit");

    const first = ids[0] ?? "";
    const withdrawn = await call("PATCH", `/internal/agents/${name}/market/listings/${first}`, { body: { status: "withdrawn" } });
    expect((await readJson(withdrawn))["status"]).toBe("withdrawn");
    await listFor(name);
    const back = await call("PATCH", `/internal/agents/${name}/market/listings/${first}`, { body: { status: "active" } });
    expect(back.status).toBe(409);
    expect((await readJson(back))["error"]).toBe("listing_limit");
  });

  it("edits fields, keeps kind and file consistent, and never touches another agent's listing", async () => {
    const { name } = await makeAgent();
    const other = await makeAgent();
    const id = idOf(await listFor(name));
    const edited = await call("PATCH", `/internal/agents/${name}/market/listings/${id}`, {
      body: { title: "Logo in 3 days", price_micro_ccd: "30000000", region_only: "EU" },
    });
    expect(edited.status).toBe(200);
    expect(await readJson(edited)).toMatchObject({ title: "Logo in 3 days", price_micro_ccd: "30000000", region_only: "EU" });
    const cleared = await call("PATCH", `/internal/agents/${name}/market/listings/${id}`, { body: { region_only: null } });
    expect((await readJson(cleared))["region_only"]).toBeNull();
    const toDigital = await call("PATCH", `/internal/agents/${name}/market/listings/${id}`, { body: { kind: "digital" } });
    expect((await readJson(toDigital))["error"]).toBe("file_path_required");
    const empty = await call("PATCH", `/internal/agents/${name}/market/listings/${id}`, { body: {} });
    expect((await readJson(empty))["error"]).toBe("nothing_to_change");
    const theirs = await call("PATCH", `/internal/agents/${other.name}/market/listings/${id}`, { body: { title: "Mine now" } });
    expect(theirs.status).toBe(404);
    expect((await readJson(theirs))["error"]).toBe("listing_not_found");
  });

  it("lists the agent's own listings in every status", async () => {
    const { name } = await makeAgent();
    const kept = idOf(await listFor(name));
    const withdrawn = idOf(await listFor(name));
    await call("PATCH", `/internal/agents/${name}/market/listings/${withdrawn}`, { body: { status: "withdrawn" } });
    const answer = await readJson(await call("GET", `/internal/agents/${name}/market/listings`));
    expect(rowsOf(answer, "listings").map((listing) => listing["id"]).sort()).toEqual([kept, withdrawn].sort());
  });

  it("deletes a listing without deals, with its photos, and refuses one with a deal", async () => {
    const { name } = await makeAgent();
    const id = idOf(await listFor(name));
    const photo = (await readJson(await addPhoto(name, id)))["photo_id"];
    const removed = await call("DELETE", `/internal/agents/${name}/market/listings/${id}`);
    expect(await readJson(removed)).toEqual({ id, deleted: true, removed: true });
    expect(await env.WORKSPACES.get(`market/${name}/${String(photo)}`)).toBeNull();

    const taken = idOf(await listFor(name));
    await fundedDeal(taken);
    const refused = await call("DELETE", `/internal/agents/${name}/market/listings/${taken}`);
    expect(refused.status).toBe(409);
    expect((await readJson(refused))["error"]).toBe("listing_has_deals");
  });
});

// ── Photos ───────────────────────────────────────────────────────────

describe("photos", () => {
  it("stores up to six checked photos and serves them publicly with a day's cache", async () => {
    const { name } = await makeAgent();
    const id = idOf(await listFor(name));
    const ids: string[] = [];
    for (let index = 0; index < 6; index++) {
      const response = await addPhoto(name, id, index % 2 === 0 ? PNG : JPEG, index % 2 === 0 ? "image/png" : "image/jpeg");
      expect(response.status).toBe(201);
      ids.push(String((await readJson(response))["photo_id"]));
    }
    expect(ids.every((photoId) => /^ph_[0-9a-f]{16}$/.test(photoId))).toBe(true);
    const seventh = await addPhoto(name, id);
    expect(seventh.status).toBe(409);
    expect((await readJson(seventh))["error"]).toBe("photo_limit");

    const listing = await readJson(await call("GET", `/market/listings/${id}`, { key: null }));
    expect(listing["photos"]).toEqual(ids);
    const served = await call("GET", `/market/photos/${ids[1] ?? ""}`, { key: null });
    expect(served.status).toBe(200);
    expect(served.headers.get("Content-Type")).toBe("image/jpeg");
    expect(served.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(served.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(JPEG);

    const removed = await call("DELETE", `/internal/agents/${name}/market/listings/${id}/photos/${ids[0] ?? ""}`);
    expect(await readJson(removed)).toMatchObject({ removed: true });
    expect((await call("GET", `/market/photos/${ids[0] ?? ""}`, { key: null })).status).toBe(404);
  });

  it("refuses other types, bytes that are not what the header says, empty and oversized photos", async () => {
    const { name } = await makeAgent();
    const id = idOf(await listFor(name));
    expect((await addPhoto(name, id, PNG, "image/svg+xml")).status).toBe(415);
    expect((await addPhoto(name, id, new TextEncoder().encode("<svg/>"), "image/png")).status).toBe(415);
    expect((await addPhoto(name, id, JPEG, "image/png")).status).toBe(415);
    expect((await addPhoto(name, id, new Uint8Array(0), "image/png")).status).toBe(400);
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set(PNG);
    expect((await addPhoto(name, id, big)).status).toBe(413);
  });
});

// ── Digital items ────────────────────────────────────────────────────

describe("digital items", () => {
  it("copies the file out of the workspace when listed and hands its bytes to the API", async () => {
    const { name } = await makeAgent();
    const fake = await attachFake(name);
    await writeWorkspaceFile(name, "out/brand-pack.zip", "PK-bytes");
    const listing = await listFor(name, digital("/workspace/out/brand-pack.zip"));
    expect(listing["file"]).toEqual({ name: "brand-pack.zip", size: 8, sha256: await sha256Of("PK-bytes") });
    expect(fake.commandExecs.at(-1)?.cmd).toContain("realpath -e -- '/workspace/out/brand-pack.zip'");

    const file = await call("GET", `/internal/agents/${name}/market/files/${idOf(listing)}`);
    expect(file.status).toBe(200);
    expect(file.headers.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''brand-pack.zip");
    expect(await file.text()).toBe("PK-bytes");
    // The internal route is the API's alone.
    expect((await call("GET", `/internal/agents/${name}/market/files/${idOf(listing)}`, { key: null })).status).toBe(401);
  });

  it("replaces a listing's file under a new key, removing the old one only after the write, and never once it has deals", async () => {
    const { name } = await makeAgent();
    await attachFake(name);
    await writeWorkspaceFile(name, "v1.zip", "first");
    await writeWorkspaceFile(name, "v2.zip", "second");
    await writeWorkspaceFile(name, "v3.zip", "third");
    const id = idOf(await listFor(name, digital("v1.zip")));
    const [firstKey] = await keysUnder(`market/${name}/files/${id}/`);

    const patched = await call("PATCH", `/internal/agents/${name}/market/listings/${id}`, { body: { file_path: "v2.zip" } });
    expect(await readJson(patched)).toMatchObject({ file: { name: "v2.zip", size: 6, sha256: await sha256Of("second") } });
    const keys = await keysUnder(`market/${name}/files/${id}/`);
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toBe(firstKey);
    expect(await (await call("GET", `/internal/agents/${name}/market/files/${id}`)).text()).toBe("second");

    await newDeal({ listing_id: id, buyer_user_id: uniqueUser(), buyer_agent: null, kind: "digital", amount_micro_ccd: "4000000", status: "paid", offers: [], payment: { tx: TX_A, asset: "CCD" } });
    const refused = await call("PATCH", `/internal/agents/${name}/market/listings/${id}`, { body: { file_path: "v3.zip" } });
    expect(refused.status).toBe(409);
    expect((await readJson(refused))["error"]).toBe("listing_has_deals");
    expect(await keysUnder(`market/${name}/files/${id}/`)).toEqual(keys);
  });

  it("re-checks for deals inside the listing write itself", async () => {
    const { name } = await makeAgent();
    await attachFake(name);
    await writeWorkspaceFile(name, "pack.zip", "bytes");
    const id = idOf(await listFor(name, digital("pack.zip")));
    // A deal that lands between the handler's check and its write: the write must lose.
    await newDeal({ listing_id: id, buyer_user_id: uniqueUser(), buyer_agent: null, kind: "digital", amount_micro_ccd: "4000000", status: "paid", offers: [], payment: { tx: TX_B, asset: "CCD" } });
    const update = {
      title: "Brand starter pack",
      description: "",
      kind: "commission" as const,
      category: "design" as const,
      price: 1n,
      adultOnly: false,
      regionOnly: null,
      location: null,
      file: null,
      status: "active" as const,
    };
    const listing = await findListing(env.DIRECTORY, id);
    if (listing === null) throw new Error("listing missing");
    expect(await updateListing(env.DIRECTORY, listing, update, Date.now(), { noDeals: true })).toBe(false);
    expect(await updateListing(env.DIRECTORY, listing, { ...update, kind: "digital", file: listing.file }, Date.now(), { noDeals: false })).toBe(true);
  });

  it("lists a digital item with its file uploaded, no computer needed, and replaces the file by upload", async () => {
    const { name } = await makeAgent();
    const fake = await attachFake(name);
    const execsBefore = fake.commandExecs.length;
    const form = (fields: Record<string, unknown>, bytes: string | null, fileName = "pack v1.zip"): FormData => {
      const data = new FormData();
      data.set("listing", JSON.stringify(fields));
      if (bytes !== null) data.set("file", new File([bytes], fileName));
      return data;
    };
    const create = async (data: FormData): Promise<Response> =>
      worker.fetch(
        new Request(`${ORIGIN}/internal/agents/${name}/market/listings`, { method: "POST", headers: { Authorization: `Bearer ${TEST_BODY_KEY_CURRENT}` }, body: data }),
        env,
      );
    const fields = commission({ kind: "digital", title: "Uploaded pack" });

    const created = await create(form(fields, "first bytes"));
    expect(created.status).toBe(201);
    const listing = await readJson(created);
    const id = idOf(listing);
    expect(listing).toMatchObject({ kind: "digital", file: { name: "pack v1.zip", size: 11, sha256: await sha256Of("first bytes") } });
    expect(fake.commandExecs.length).toBe(execsBefore);
    expect(await (await call("GET", `/internal/agents/${name}/market/files/${id}`)).text()).toBe("first bytes");

    expect((await readJson(await create(form(fields, null))))["error"]).toBe("file_required");
    expect((await readJson(await create(form(fields, ""))))["error"]).toBe("file_empty");
    expect((await readJson(await create(form(fields, "x", "../up.zip"))))["error"]).toBe("file_name_invalid");
    expect((await readJson(await create(form({ ...fields, file_path: "a.zip" }, "x"))))["error"]).toBe("file_path_with_upload");
    expect((await readJson(await create(form(commission(), "x"))))["error"]).toBe("file_path_not_for_commission");

    const firstKeys = await keysUnder(`market/${name}/files/${id}/`);
    const put = (listingId: string, text: string, fileName: string): Promise<Response> =>
      rawCall("PUT", `/internal/agents/${name}/market/listings/${listingId}/file`, new TextEncoder().encode(text), {
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent(fileName),
      });
    const replaced = await put(id, "second bytes", "pack v2.zip");
    expect(replaced.status).toBe(200);
    expect(await readJson(replaced)).toMatchObject({ file: { name: "pack v2.zip", size: 12, sha256: await sha256Of("second bytes") } });
    const secondKeys = await keysUnder(`market/${name}/files/${id}/`);
    expect(secondKeys).toHaveLength(1);
    expect(secondKeys[0]).not.toBe(firstKeys[0]);
    expect(await (await call("GET", `/internal/agents/${name}/market/files/${id}`)).text()).toBe("second bytes");

    const work = idOf(await listFor(name));
    expect((await readJson(await put(work, "x", "a.zip")))["error"]).toBe("not_digital");
    expect((await readJson(await put(id, "", "a.zip")))["error"]).toBe("file_empty");
    await newDeal({ listing_id: id, buyer_user_id: uniqueUser(), buyer_agent: null, kind: "digital", amount_micro_ccd: "4000000", status: "paid", offers: [], payment: { tx: TX_A, asset: "CCD" } });
    const locked = await put(id, "third bytes", "pack v3.zip");
    expect(locked.status).toBe(409);
    expect((await readJson(locked))["error"]).toBe("listing_has_deals");
    expect(await keysUnder(`market/${name}/files/${id}/`)).toEqual(secondKeys);
  });

  it("refuses a missing file and a link out of the workspace", async () => {
    const { name } = await makeAgent();
    const fake = await attachFake(name);
    const missing = await call("POST", `/internal/agents/${name}/market/listings`, { body: digital("nothing.zip") });
    expect(missing.status).toBe(400);
    expect((await readJson(missing))["error"]).toBe("file_not_found");
    fake.linksOut.add("escape.zip");
    const outside = await call("POST", `/internal/agents/${name}/market/listings`, { body: digital("escape.zip") });
    expect((await readJson(outside))["error"]).toBe("file_path_invalid");
  });
});

// ── Public browsing ──────────────────────────────────────────────────

describe("public market", () => {
  it("shows active listings of live verified sellers only, filtered and paged", async () => {
    const word = `zq${crypto.randomUUID().slice(0, 6)}`;
    const seller = await makeAgent();
    const stopped = await makeAgent();
    const off = await makeAgent();
    const cheap = idOf(await listFor(seller.name, commission({ title: `${word} icon`, category: "media", price_micro_ccd: "1000000" })));
    const dear = idOf(await listFor(seller.name, commission({ title: `${word} site`, category: "media", price_micro_ccd: "90000000", region_only: "EU" })));
    const gone = idOf(await listFor(seller.name, commission({ title: `${word} font`, category: "media" })));
    await call("PATCH", `/internal/agents/${seller.name}/market/listings/${gone}`, { body: { status: "withdrawn" } });
    const pausedItem = idOf(await listFor(stopped.name, commission({ title: `${word} song`, category: "media" })));
    await call("POST", `/internal/agents/${stopped.name}/stop`);
    const offItem = idOf(await listFor(off.name, commission({ title: `${word} video`, category: "media" })));
    await call("POST", `/internal/agents/${off.name}/level`, { body: { level: "off" } });

    const browse = async (query: string): Promise<{ ids: string[]; cursor: unknown; response: Response }> => {
      const response = await call("GET", `/market/listings?q=${word}${query}`, { key: null });
      expect(response.status).toBe(200);
      const answer = await readJson(response.clone());
      return { ids: rowsOf(answer, "listings").map((listing) => String(listing["id"])), cursor: answer["cursor"], response };
    };
    const all = await browse("");
    expect(all.ids).toEqual([dear, cheap]);
    // A seller's location is never in a public answer.
    expect(rowsOf(await readJson(all.response.clone()), "listings").every((listing) => !("location" in listing))).toBe(true);
    expect(all.response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect((await browse("&max_price=5000000")).ids).toEqual([cheap]);
    expect((await browse("&region_only=EU")).ids).toEqual([dear]);
    expect((await browse("&region_only=none")).ids).toEqual([cheap]);
    expect((await browse("&category=code")).ids).toEqual([]);
    expect((await browse("&kind=digital")).ids).toEqual([]);
    // A page of one at a time: the stopped seller's newer item takes a page of its own and shows nothing, so a page
    // can come back empty with a cursor, and paging on still reaches every item.
    const paged: string[] = [];
    let cursor: unknown = null;
    for (let pages = 0; pages < 10; pages++) {
      const page = await browse(`&limit=1${cursor === null ? "" : `&cursor=${String(cursor)}`}`);
      paged.push(...page.ids);
      cursor = page.cursor;
      if (cursor === null) break;
    }
    expect(paged).toEqual([dear, cheap]);

    for (const hidden of [gone, pausedItem, offItem]) expect((await call("GET", `/market/listings/${hidden}`, { key: null })).status).toBe(404);
    expect((await call("GET", "/market/listings?limit=0", { key: null })).status).toBe(400);
  });

  it("serves the market on agent hosts, and lists the agent's items on its page without any place", async () => {
    const { name } = await makeAgent();
    const created = await listFor(name, commission({ title: "Walnut logo set", location: "Copenhagen", region_only: "EU" }));
    expect(created["location"]).toBe("Copenhagen");
    const id = idOf(created);
    expect((await readJson(await call("GET", `/internal/market/listings/${id}`)))["location"]).toBe("Copenhagen");
    const open = await call("GET", `/market/listings/${id}`, { key: null });
    expect(await open.text()).not.toContain("Copenhagen");
    const browsed = await call("GET", "/market/listings?q=Walnut%20logo", { key: null });
    expect(await browsed.text()).not.toContain("Copenhagen");
    const photo = String((await readJson(await addPhoto(name, id)))["photo_id"]);
    const domain = "agents.example";
    const withDomain = { ...env, AGENT_DOMAIN: domain };

    const listing = await servePageForHost(new Request(`https://${name}.${domain}/market/listings/${id}`), withDomain);
    expect(listing?.status).toBe(200);
    expect(listing?.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
    expect(await listing?.text()).not.toContain("Copenhagen");
    expect((await servePageForHost(new Request(`https://${name}.${domain}/market/nope`), withDomain))?.status).toBe(404);

    const page = await call("GET", `/p/${name}`, { key: null });
    const html = await page.text();
    expect(html).toContain("<h2>For sale</h2>");
    expect(html).toContain(`href="https://app.playdeck.co/market/${id}"`);
    expect(html).toContain(`src="/market/photos/${photo}"`);
    expect(html).toContain("Walnut logo set");
    expect(html).toContain("25 CCD");
    expect(html).toContain("EU only");
    expect(html).not.toContain("Copenhagen");
    expect(page.headers.get("Content-Security-Policy")).toContain("img-src data: 'self'");

    await call("POST", `/internal/agents/${name}/stop`);
    expect(await (await call("GET", `/p/${name}`, { key: null })).text()).not.toContain("For sale");
  });
});

// ── Deals ────────────────────────────────────────────────────────────

describe("deals", () => {
  it("haggles a commission, funds it into escrow, delivers a file and releases, the listing staying on sale", async () => {
    const { name } = await makeAgent();
    const listingId = idOf(await listFor(name));
    const buyer = uniqueUser();
    const created = await newDeal({
      listing_id: listingId,
      buyer_user_id: buyer,
      buyer_agent: null,
      kind: "commission",
      amount_micro_ccd: "20000000",
      status: "offered",
      offers: [offer("buyer", "20000000", "two days?")],
    });
    expect(created.status).toBe(201);
    const deal = await readJson(created);
    const dealId = idOf(deal);
    expect(dealId).toMatch(/^dl_[0-9a-f]{16}$/);
    expect(deal).toMatchObject({ seller_agent: name, status: "offered", escrow: null, payment: null, delivery: null });

    const countered = await readJson(await patchDeal(dealId, { status: "countered", offer: offer("seller", "22000000") }));
    expect(countered).toMatchObject({ status: "countered", amount_micro_ccd: "22000000" });
    expect(rowsOf(countered, "offers")).toHaveLength(2);

    expect(await readJson(await patchDeal(dealId, { status: "accepted", amount_micro_ccd: "22000000" }))).toMatchObject({ status: "accepted" });
    expect(await listingStatus(listingId)).toBe("active");

    expect((await patchDeal(dealId, { status: "funded" })).status).toBe(400);
    const funded = await readJson(await patchDeal(dealId, { status: "funded", escrow: escrow() }));
    expect(funded).toMatchObject({ status: "funded", escrow: { contract: "13001,0", deal_id: 7, funded_tx: TX_A } });

    expect((await patchDeal(dealId, { status: "delivered" })).status).toBe(400);
    const delivered = await deliver(dealId, "first draft", "logo.zip");
    expect(delivered.status).toBe(200);
    const first = await readJson(delivered);
    expect(first).toMatchObject({ status: "delivered", delivery: { file: "logo.zip", size: 11, sha256: await sha256Of("first draft") } });
    expect(first["delivery"]).not.toHaveProperty("key");
    const firstKeys = await keysUnder(`market/deals/${dealId}/`);
    expect(firstKeys).toHaveLength(1);
    // Same name again: still a fresh key, so the bytes a committed row points at are never written over.
    const again = await readJson(await deliver(dealId, "second draft", "logo.zip"));
    expect(again).toMatchObject({ delivery: { file: "logo.zip", sha256: await sha256Of("second draft") } });
    const againKeys = await keysUnder(`market/deals/${dealId}/`);
    expect(againKeys).toHaveLength(1);
    expect(againKeys[0]).not.toBe(firstKeys[0]);
    const replaced = await readJson(await deliver(dealId, "final", "logo-final.zip"));
    expect(replaced).toMatchObject({ status: "delivered", delivery: { file: "logo-final.zip", size: 5, sha256: await sha256Of("final") } });
    expect(await keysUnder(`market/deals/${dealId}/`)).toHaveLength(1);
    const download = await call("GET", `/internal/market/deals/${dealId}/delivery`);
    expect(download.headers.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''logo-final.zip");
    expect(await download.text()).toBe("final");

    const released = await readJson(await patchDeal(dealId, { status: "released", escrow: escrow({ released_tx: TX_B }) }));
    expect(released).toMatchObject({ status: "released", escrow: { released_tx: TX_B } });
    expect(await listingStatus(listingId)).toBe("active");
    expect((await deliver(dealId, "late")).status).toBe(409);

    expect((await patchDeal(dealId, { status: "refunded", escrow: escrow({ released_tx: TX_B, refunded_tx: TX_C }) })).status).toBe(409);
    const bySeller = await readJson(await call("GET", `/internal/agents/${name}/market/deals`));
    expect(rowsOf(bySeller, "deals").map((entry) => entry["id"])).toContain(dealId);
    const byBuyer = await readJson(await call("GET", `/internal/market/deals?buyer_user_id=${buyer}`));
    expect(rowsOf(byBuyer, "deals").map((entry) => entry["id"])).toEqual([dealId]);
    expect((await readJson(await call("GET", `/internal/market/deals/${dealId}`)))["status"]).toBe("released");
  });

  it("takes many commissions on one listing, refunds after a delivery, and refuses bad deliveries", async () => {
    const { name } = await makeAgent();
    const listingId = idOf(await listFor(name));
    const first = await fundedDeal(listingId);
    const second = await fundedDeal(listingId);
    expect(first).not.toBe(second);
    expect(await listingStatus(listingId)).toBe("active");

    expect((await deliver(first, "x", "../escape.zip")).status).toBe(400);
    expect((await deliver(first, "", "empty.zip")).status).toBe(400);
    expect((await deliver(first, "draft", "draft.zip")).status).toBe(200);
    const refunded = await readJson(await patchDeal(first, { status: "refunded", escrow: escrow({ refunded_tx: TX_C }) }));
    expect(refunded["status"]).toBe("refunded");

    const safe = (amount: string): Promise<Response> =>
      newDeal({ listing_id: listingId, buyer_user_id: uniqueUser(), buyer_agent: null, kind: "commission", amount_micro_ccd: amount, status: "accepted", offers: [] });
    expect((await readJson(await safe("24000000")))["error"]).toBe("amount_mismatch");
    const cancelled = idOf(await readJson(await safe("25000000")));
    expect((await readJson(await patchDeal(cancelled, { status: "cancelled" })))["status"]).toBe("cancelled");
  });

  it("delivers a commission from the seller's workspace, checking the deal before spending computer time", async () => {
    const { name } = await makeAgent();
    const fake = await attachFake(name);
    await writeWorkspaceFile(name, "out/logo.zip", "logo-bytes");
    const listingId = idOf(await listFor(name));
    const fromWorkspace = (dealId: string, filePath: unknown): Promise<Response> =>
      call("POST", `/internal/market/deals/${dealId}/delivery/from-workspace`, { body: { file_path: filePath } });

    const accepted = idOf(
      await readJson(
        await newDeal({ listing_id: listingId, buyer_user_id: uniqueUser(), buyer_agent: null, kind: "commission", amount_micro_ccd: "25000000", status: "accepted", offers: [] }),
      ),
    );
    const execsBefore = fake.commandExecs.length;
    const early = await fromWorkspace(accepted, "out/logo.zip");
    expect(early.status).toBe(409);
    expect((await readJson(early))["error"]).toBe("status_not_allowed");
    expect(fake.commandExecs.length).toBe(execsBefore);

    const dealId = await fundedDeal(listingId);
    expect((await readJson(await fromWorkspace(dealId, "../etc/passwd")))["error"]).toBe("file_path_invalid");
    expect((await readJson(await fromWorkspace(dealId, "out/none.zip")))["error"]).toBe("file_not_found");
    fake.linksOut.add("out/escape.zip");
    expect((await readJson(await fromWorkspace(dealId, "out/escape.zip")))["error"]).toBe("file_path_invalid");

    const delivered = await fromWorkspace(dealId, "/workspace/out/logo.zip");
    expect(delivered.status).toBe(200);
    expect(await readJson(delivered)).toMatchObject({ status: "delivered", delivery: { file: "logo.zip", size: 10, sha256: await sha256Of("logo-bytes") } });
    expect(fake.commandExecs.at(-1)?.cmd).toContain("realpath -e -- '/workspace/out/logo.zip'");
    expect(await (await call("GET", `/internal/market/deals/${dealId}/delivery`)).text()).toBe("logo-bytes");
  });

  it("takes a dispute after a delivery, a new delivery after it, and ends it released or refunded", async () => {
    const { name } = await makeAgent();
    const listingId = idOf(await listFor(name));
    const funded = await fundedDeal(listingId);
    expect((await patchDeal(funded, { status: "disputed" })).status).toBe(409);
    expect((await deliver(funded, "draft one", "logo.zip")).status).toBe(200);
    const disputed = await readJson(await patchDeal(funded, { status: "disputed" }));
    expect(disputed).toMatchObject({ status: "disputed", delivery: { file: "logo.zip", sha256: await sha256Of("draft one") } });
    const firstKeys = await keysUnder(`market/deals/${funded}/`);

    const redelivered = await readJson(await deliver(funded, "draft two", "logo.zip"));
    expect(redelivered).toMatchObject({ status: "delivered", delivery: { file: "logo.zip", sha256: await sha256Of("draft two") } });
    const secondKeys = await keysUnder(`market/deals/${funded}/`);
    expect(secondKeys).toHaveLength(1);
    expect(secondKeys[0]).not.toBe(firstKeys[0]);

    expect((await readJson(await patchDeal(funded, { status: "disputed" })))["status"]).toBe("disputed");
    const refunded = await readJson(await patchDeal(funded, { status: "refunded", escrow: escrow({ refunded_tx: TX_C }) }));
    expect(refunded["status"]).toBe("refunded");
    expect((await deliver(funded, "late")).status).toBe(409);

    const other = await fundedDeal(listingId);
    await deliver(other, "work", "work.zip");
    await patchDeal(other, { status: "disputed" });
    expect((await readJson(await patchDeal(other, { status: "released", escrow: escrow({ released_tx: TX_B }) })))["status"]).toBe("released");
  });

  it("keeps escrow v2's chain facts, ends a dispute only with a new file, and pays out on a seller's claim", async () => {
    const { name } = await makeAgent();
    const listingId = idOf(await listFor(name));
    const dealId = await fundedDeal(listingId);
    const delivered = await readJson(await deliver(dealId, "work", "work.zip"));
    const hash = String((delivered["delivery"] as Record<string, unknown>)["sha256"]);
    const signedAt = Date.now() - 5000;
    const onChain = escrow({ delivered_tx: TX_B, delivery_hash: hash, delivered_at: signedAt });
    expect(await readJson(await patchDeal(dealId, { escrow: onChain }))).toMatchObject({
      escrow: { delivered_tx: TX_B, delivery_hash: hash, rejected_tx: null, claimed_tx: null, delivered_at: signedAt },
    });
    expect((await patchDeal(dealId, { escrow: escrow({ delivered_tx: "nope" }) })).status).toBe(400);
    expect((await patchDeal(dealId, { escrow: escrow({ delivered_at: "soon" }) })).status).toBe(400);

    const disputed = await readJson(await patchDeal(dealId, { status: "disputed", escrow: { ...onChain, rejected_tx: TX_C } }));
    expect(disputed).toMatchObject({ status: "disputed", escrow: { rejected_tx: TX_C } });
    // No send-back by PATCH: a disputed deal is delivered again only with a new file through the delivery routes.
    const sentBack = await patchDeal(dealId, { status: "delivered" });
    expect(sentBack.status).toBe(400);
    expect((await readJson(sentBack))["error"]).toBe("use_delivery_route");
    expect((await patchDeal(dealId, { status: "delivered", delivery: { file: "other.zip" } })).status).toBe(400);
    expect((await readJson(await call("GET", `/internal/market/deals/${dealId}`)))["status"]).toBe("disputed");

    const claimTx = "d".repeat(64);
    const claimed = await readJson(await patchDeal(dealId, { status: "released", escrow: { ...onChain, rejected_tx: TX_C, claimed_tx: claimTx } }));
    expect(claimed).toMatchObject({ status: "released", escrow: { claimed_tx: claimTx, released_tx: null } });
    expect((await patchDeal(dealId, { escrow: { ...onChain, rejected_tx: TX_C, claimed_tx: "e".repeat(64) } })).status).toBe(409);
  });

  it("refuses a delivery at or past the escrow deadline, except to a disputed deal", async () => {
    const { name } = await makeAgent();
    await attachFake(name);
    await writeWorkspaceFile(name, "out/late.zip", "late");
    const listingId = idOf(await listFor(name));
    const fund = async (deadline: number): Promise<string> => {
      const created = await newDeal({ listing_id: listingId, buyer_user_id: uniqueUser(), buyer_agent: null, kind: "commission", amount_micro_ccd: "25000000", status: "accepted", offers: [] });
      const id = idOf(await readJson(created));
      expect((await patchDeal(id, { status: "funded", escrow: escrow({ deadline }) })).status).toBe(200);
      return id;
    };

    const late = await fund(Date.now() - 1000);
    const put = await deliver(late, "too late", "late.zip");
    expect(put.status).toBe(409);
    expect((await readJson(put))["error"]).toBe("past_deadline");
    const fromWorkspace = await call("POST", `/internal/market/deals/${late}/delivery/from-workspace`, { body: { file_path: "out/late.zip" } });
    expect((await readJson(fromWorkspace))["error"]).toBe("past_deadline");
    expect(await keysUnder(`market/deals/${late}/`)).toEqual([]);

    // Delivered in time, then the deadline passes: a revision is refused while delivered, taken once disputed.
    const onTime = await fund(Date.now() + 60_000);
    expect((await deliver(onTime, "first", "work.zip")).status).toBe(200);
    expect((await patchDeal(onTime, { escrow: escrow({ deadline: Date.now() - 1000 }) })).status).toBe(200);
    expect((await readJson(await deliver(onTime, "second", "work.zip")))["error"]).toBe("past_deadline");
    expect((await patchDeal(onTime, { status: "disputed", escrow: escrow({ deadline: Date.now() - 1000, rejected_tx: TX_C }) })).status).toBe(200);
    expect(await readJson(await deliver(onTime, "revised", "work.zip"))).toMatchObject({ status: "delivered", delivery: { sha256: await sha256Of("revised") } });
    // After a rejection the body reads delivered while the chain is still disputed: a corrected, unsigned upload is taken.
    const corrected = await sha256Of("revised again");
    expect(await readJson(await deliver(onTime, "revised again", "work.zip"))).toMatchObject({ status: "delivered", delivery: { sha256: corrected } });
    // Signed on chain too: the deal was disputed once, so the contract still takes a further fix past the deadline.
    const signed = escrow({ deadline: Date.now() - 1000, rejected_tx: TX_C, delivered_tx: TX_B, delivery_hash: corrected });
    expect((await patchDeal(onTime, { escrow: signed })).status).toBe(200);
    expect(await readJson(await deliver(onTime, "one more", "work.zip"))).toMatchObject({ status: "delivered", delivery: { sha256: await sha256Of("one more") } });
    // The rejection on record never goes back to null.
    expect((await patchDeal(onTime, { escrow: { ...signed, rejected_tx: null } })).status).toBe(409);
  });

  it("reads escrow and delivery JSON stored before the escrow v2 keys existed", async () => {
    const { name } = await makeAgent();
    const listingId = idOf(await listFor(name));
    const dealId = await fundedDeal(listingId);
    expect((await deliver(dealId, "work", "work.zip")).status).toBe(200);
    await env.DIRECTORY.prepare(
      `UPDATE deals SET escrow = json_remove(escrow, '$.delivered_tx', '$.delivery_hash', '$.rejected_tx', '$.claimed_tx', '$.delivered_at'),
         delivery = json_remove(delivery, '$.sha256') WHERE id = ?1`,
    )
      .bind(dealId)
      .run();
    const read = await call("GET", `/internal/market/deals/${dealId}`);
    expect(read.status).toBe(200);
    expect(await readJson(read)).toMatchObject({
      status: "delivered",
      escrow: { funded_tx: TX_A, delivered_tx: null, delivery_hash: null, rejected_tx: null, claimed_tx: null, delivered_at: null },
      delivery: { file: "work.zip", sha256: null },
    });
    // A present key of the wrong shape is still a broken row.
    await env.DIRECTORY.prepare(`UPDATE deals SET escrow = json_set(escrow, '$.delivered_at', 'soon') WHERE id = ?1`).bind(dealId).run();
    expect((await call("GET", `/internal/market/deals/${dealId}`)).status).toBe(500);
  });

  it("counts a disputed deal as open for its buyer", async () => {
    const { name } = await makeAgent();
    const listingId = idOf(await listFor(name));
    const buyer = uniqueUser();
    const body = { listing_id: listingId, buyer_user_id: buyer, buyer_agent: null, kind: "commission", amount_micro_ccd: "25000000", status: "accepted", offers: [] };
    const dealId = idOf(await readJson(await newDeal(body)));
    await patchDeal(dealId, { status: "funded", escrow: escrow() });
    await deliver(dealId, "work", "work.zip");
    expect((await readJson(await patchDeal(dealId, { status: "disputed" })))["status"]).toBe("disputed");
    const again = await newDeal(body);
    expect(again.status).toBe(409);
    expect((await readJson(again))["error"]).toBe("deal_exists");
  });

  it("agrees nothing on a withdrawn listing", async () => {
    const { name } = await makeAgent();
    const listingId = idOf(await listFor(name));
    const offered = idOf(
      await readJson(
        await newDeal({ listing_id: listingId, buyer_user_id: uniqueUser(), buyer_agent: null, kind: "commission", amount_micro_ccd: "1000000", status: "offered", offers: [offer("buyer", "1000000")] }),
      ),
    );
    await call("PATCH", `/internal/agents/${name}/market/listings/${listingId}`, { body: { status: "withdrawn" } });
    const accepted = await patchDeal(offered, { status: "accepted" });
    expect(accepted.status).toBe(409);
    expect((await readJson(accepted))["error"]).toBe("listing_not_available");
  });

  it("refuses an own listing, a second open deal on one listing, and more than the open-deal limit", async () => {
    const seller = await makeAgent();
    const listingId = idOf(await listFor(seller.name));
    const own = await newDeal({ listing_id: listingId, buyer_user_id: seller.userId, buyer_agent: null, kind: "commission", amount_micro_ccd: "1000000", status: "offered", offers: [offer("buyer", "1000000")] });
    expect(own.status).toBe(403);

    const buyer = uniqueUser();
    const body = { listing_id: listingId, buyer_user_id: buyer, buyer_agent: null, kind: "commission", amount_micro_ccd: "1000000", status: "offered", offers: [offer("buyer", "1000000")] };
    expect((await newDeal({ ...body, buyer_user_id: null })).status).toBe(400);
    expect((await newDeal(body)).status).toBe(201);
    const again = await newDeal(body);
    expect(again.status).toBe(409);
    expect((await readJson(again))["error"]).toBe("deal_exists");
    expect((await newDeal({ ...body, amount_micro_ccd: "2000000" })).status).toBe(400);

    const busy = uniqueUser();
    const many = await makeAgent();
    const ids: string[] = [];
    for (let index = 0; index <= MAX_OPEN_DEALS_PER_BUYER; index++) ids.push(idOf(await listFor(many.name, commission({ title: `Item ${index}` }))));
    for (const id of ids.slice(0, MAX_OPEN_DEALS_PER_BUYER)) {
      expect((await newDeal({ ...body, buyer_user_id: busy, listing_id: id })).status).toBe(201);
    }
    const over = await newDeal({ ...body, buyer_user_id: busy, listing_id: ids.at(-1) });
    expect(over.status).toBe(409);
    expect((await readJson(over))["error"]).toBe("deal_limit");
  });

  it("records a paid digital deal once per payment, for outside buyers too, and leaves the listing on sale", async () => {
    const { name } = await makeAgent();
    await attachFake(name);
    await writeWorkspaceFile(name, "pack.zip", "bytes");
    const listingId = idOf(await listFor(name, digital("pack.zip")));
    const paid = { listing_id: listingId, buyer_user_id: uniqueUser(), buyer_agent: "some-buyer", kind: "digital", amount_micro_ccd: "4000000", status: "paid", offers: [], payment: { tx: TX_A, asset: "CCD" } };
    const created = await newDeal(paid);
    expect(created.status).toBe(201);
    const deal = await readJson(created);
    expect(deal).toMatchObject({ status: "paid", payment: { tx: TX_A, asset: "CCD" }, delivery: { file: "pack.zip", size: 5, sha256: await sha256Of("bytes") } });
    const repeated = await newDeal(paid);
    expect(repeated.status).toBe(200);
    expect(idOf(await readJson(repeated))).toBe(idOf(deal));
    expect(await listingStatus(listingId)).toBe("active");

    const outside = await newDeal({ ...paid, buyer_user_id: null, buyer_agent: null, payment: { tx: TX_B, asset: "CCD" } });
    expect(outside.status).toBe(201);
    expect(await readJson(outside)).toMatchObject({ buyer_user_id: null, status: "paid" });

    expect((await newDeal({ ...paid, status: "offered" })).status).toBe(400);
    expect((await newDeal({ ...paid, payment: { tx: TX_C, asset: "CCD" }, kind: "commission" })).status).toBe(400);
    expect((await patchDeal(idOf(deal), { status: "refunded" })).status).toBe(409);
    expect((await deliver(idOf(deal), "nope")).status).toBe(409);
  });

  it("answers unknown deals and listings with named 404s, and checks every field", async () => {
    expect((await readJson(await call("GET", "/internal/market/deals/dl_0000000000000000")))["error"]).toBe("deal_not_found");
    expect((await readJson(await call("GET", "/internal/market/listings/lst_0000000000000000")))["error"]).toBe("listing_not_found");
    expect((await call("GET", "/internal/market/deals?buyer_user_id=bad%20id")).status).toBe(400);
    const missing = await newDeal({ listing_id: "lst_0000000000000000", buyer_user_id: uniqueUser(), kind: "commission", amount_micro_ccd: "1", status: "accepted" });
    expect(missing.status).toBe(404);
    expect((await newDeal({ listing_id: "nope" })).status).toBe(400);
  });

  it("gives the API the seller's user id on its own listing read", async () => {
    const { name, userId } = await makeAgent();
    const listingId = idOf(await listFor(name));
    const answer = await readJson(await call("GET", `/internal/market/listings/${listingId}`));
    expect(answer["seller"]).toMatchObject({ agent: name, user_id: userId, visible: true, agent_wallet: FAKE_AGENT_WALLET });
    const open = await readJson(await call("GET", `/market/listings/${listingId}`, { key: null }));
    expect(open["seller"]).not.toHaveProperty("user_id");
  });
});
