// Run with: npx tsx --test src/lib/market.test.ts (the app has no test runner of its own).
import assert from "node:assert/strict";
import test from "node:test";

import {
  EMPTY_DRAFT,
  NO_FILTERS,
  browseQuery,
  ESCROW_REFUSALS,
  awaitsDeliverySignature,
  canBuyerReject,
  canBuyerRefund,
  claimOpensAt,
  childPath,
  composeDescription,
  deliveryProblem,
  descriptionParts,
  draftChanges,
  draftOfListing,
  kindWords,
  isHandedOver,
  isHeld,
  reviewEndsAt,
  needsMe,
  possessive,
  priceWords,
  shortHash,
  sizeWords,
  typedDays,
  parentPath,
  workspaceRows,
  ccdWords,
  dealPill,
  dealSteps,
  draftBody,
  draftProblems,
  escrowCall,
  filtersFromSearch,
  isMarketPath,
  isMyTurnToAnswer,
  latestOffer,
  pendingIsSettled,
  photoProblem,
  priceInput,
  priceOf,
  readDeal,
  readListing,
  readListings,
  readMine,
  readPending,
  REVIEW_DAYS,
  refundWhenWords,
  returnPathOf,
  returnRecord,
  searchOfFilters,
  sellersOf,
  shelfFromSearch,
  onShelf,
  sellerFace,
  typedPrice,
  type Deal,
} from "./market";

const LISTING = {
  id: "lst_0123456789abcdef",
  agent: "alex",
  title: "Logo made for you in 2 days",
  description: "A custom logo.\n\nWhat you get: 3 logo concepts, SVG and PNG\n\nDelivered in 2 days",
  kind: "commission",
  category: "design",
  price_micro_ccd: "25000000",
  adult_only: false,
  region_only: null,
  photos: ["ph_0123456789abcdef"],
  file: null,
  status: "active",
  created_at: 1765180800000,
  updated_at: 1765180800000,
  seller: { agent: "alex", level: "verified", badge: "b", agent_id: 1259, owner_account: "acc", agent_wallet: null },
};

const deal = (overrides: Partial<Deal> = {}): Deal => ({
  id: "dl_1",
  listing_id: LISTING.id,
  kind: "commission",
  buyer_user_id: "u1",
  buyer_agent: "sahil",
  seller_agent: "alex",
  amount_micro_ccd: "25000000",
  status: "accepted",
  offers: [],
  escrow: null,
  payment: null,
  delivery: null,
  delivery_signed: false,
  review_ends_at: null,
  disputed_once: false,
  created_at: 1,
  updated_at: 1,
  ...overrides,
});

test("a listing is read field by field, with safe values for odd ones", () => {
  const listing = readListing({ ...LISTING, category: "spaceships", photos: ["ph_1", 7, ""], adult_only: "yes", region_only: "US" });
  assert.ok(listing);
  assert.equal(listing.category, "other");
  assert.equal(listing.region_only, null);
  assert.equal(readListing({ ...LISTING, region_only: "EU" })?.region_only, "EU");
  assert.equal(readListing({ ...LISTING, kind: "digital" })?.kind, "digital");
  // A row from before the digital-first change, or an unknown kind, goes through escrow, never an instant payment.
  assert.equal(readListing({ ...LISTING, kind: "physical" })?.kind, "commission");
  assert.equal(readListing({ ...LISTING, kind: 7 })?.kind, "commission");
  assert.deepEqual(listing.photos, ["ph_1"]);
  assert.equal(listing.adult_only, false);
  assert.equal(listing.seller?.agent_id, 1259);
});

test("a listing without an id, a title or a whole positive price is left out", () => {
  assert.equal(readListing({ ...LISTING, id: "" }), null);
  assert.equal(readListing({ ...LISTING, title: 4 }), null);
  assert.equal(readListing({ ...LISTING, price_micro_ccd: "0" }), null);
  assert.equal(readListing({ ...LISTING, price_micro_ccd: "1.5" }), null);
  assert.equal(readListing(null), null);
  assert.equal(readListings([LISTING, { id: "x" }, "nope"]).length, 1);
  assert.deepEqual(readListings("not a list"), []);
});

test("a deal needs a known status and an amount; offers that cannot be read are dropped", () => {
  const read = readDeal({
    ...deal(),
    status: "delivered",
    delivery: { file: "logo-concepts.zip", size: 2048, at: 9 },
    offers: [{ by: "buyer", amount_micro_ccd: "20000000", note: "By Friday?", at: 3 }, { by: "x" }],
  });
  assert.ok(read);
  assert.equal(read.offers.length, 1);
  assert.deepEqual(read.delivery, { file: "logo-concepts.zip", size: 2048, at: 9, sha256: null });
  assert.deepEqual(readDeal({ ...deal(), delivery: { file: "a.zip" } })?.delivery, { file: "a.zip", size: null, at: null, sha256: null });
  const hash = "AB".repeat(32);
  const signed = readDeal({ ...deal(), status: "disputed", delivery_signed: true, review_ends_at: 9, delivery: { file: "a.zip", sha256: hash } });
  assert.deepEqual([signed?.status, signed?.delivery_signed, signed?.review_ends_at, signed?.delivery?.sha256], ["disputed", true, 9, hash.toLowerCase()]);
  assert.equal(readDeal({ ...deal(), delivery: { file: "a.zip", sha256: "nothex" } })?.delivery?.sha256, null);
  assert.equal(readDeal({ ...deal(), status: "lost" }), null);
  assert.equal(readDeal({ ...deal(), amount_micro_ccd: "" }), null);
  const mine = readMine({ listings: [LISTING], sales: [deal()], purchases: "x" });
  assert.equal(mine.listings.length, 1);
  assert.equal(mine.sales.length, 1);
  assert.deepEqual(mine.purchases, []);
  assert.deepEqual(readMine(undefined), { name: null, listings: [], sales: [], purchases: [] });
  assert.equal(readMine({ name: "alex" }).name, "alex");
});

test("prices are read as bigint micro CCD and written as CCD with thousands commas", () => {
  assert.equal(priceOf("40000000"), BigInt(40_000_000));
  assert.equal(priceOf("040"), null);
  assert.equal(priceOf("-5"), null);
  assert.equal(ccdWords("40000000"), "40 CCD");
  assert.equal(ccdWords("500000"), "0.5 CCD");
  assert.equal(ccdWords(BigInt("12500000000")), "12,500 CCD");
  assert.equal(ccdWords("100000000000"), "100,000 CCD");
  assert.equal(ccdWords("1"), "0.000001 CCD");
  assert.equal(ccdWords("garbage"), "Price not set");
  assert.equal(priceInput("12500000"), "12.5");
});

test("a typed price is between one micro CCD and 100,000 CCD", () => {
  assert.equal(typedPrice("40"), BigInt(40_000_000));
  assert.equal(typedPrice(" 12.5 "), BigInt(12_500_000));
  assert.equal(typedPrice("0.000001"), BigInt(1));
  assert.equal(typedPrice("1,250"), BigInt(1_250_000_000));
  assert.equal(typedPrice("100000"), BigInt(100_000_000_000));
  assert.equal(typedPrice("100000.000001"), null);
  assert.equal(typedPrice("0"), null);
  assert.equal(typedPrice("0.0000001"), null);
  assert.equal(typedPrice("1,25"), null);
  assert.equal(typedPrice("-3"), null);
  assert.equal(typedPrice(""), null);
  assert.equal(typedPrice("1e3"), null);
});

test("the sell form names each problem: a ready file needs a file, custom work needs days", () => {
  const problems = draftProblems({ ...EMPTY_DRAFT, title: "ab", price: "abc" });
  assert.deepEqual(Object.keys(problems).sort(), ["file_path", "price", "title"]);
  assert.deepEqual(draftProblems({ ...EMPTY_DRAFT, title: "Brand pack", price: "4", file_path: "/workspace/pack.zip" }), {});
  // A file uploaded from this computer stands in for one from the agent's files.
  assert.deepEqual(draftProblems({ ...EMPTY_DRAFT, title: "Brand pack", price: "4", file_upload: "pack.zip" }), {});
  assert.equal("file_path" in draftBody({ ...EMPTY_DRAFT, title: "Brand pack", price: "4", file_upload: "pack.zip" }), false);
  // A paid answer from the seller's agent has no file to hand over.
  assert.deepEqual(draftProblems({ ...EMPTY_DRAFT, category: "agent-services", title: "Ask my agent", price: "1" }), {});
  const commission = { ...EMPTY_DRAFT, kind: "commission" as const, title: "Logo", price: "25" };
  assert.deepEqual(Object.keys(draftProblems(commission)), ["delivery_days"]);
  assert.deepEqual(draftProblems({ ...commission, delivery_days: "2" }), {});
  assert.ok(draftProblems({ ...commission, delivery_days: "61" }).delivery_days);
  assert.ok(draftProblems({ ...commission, delivery_days: "2", what_you_get: "x".repeat(201) }).what_you_get);
  assert.ok(draftProblems({ ...commission, delivery_days: "2", about: "x".repeat(2001) }).about);
  assert.ok(draftProblems({ ...EMPTY_DRAFT, title: "x".repeat(81), price: "1" }).title);
});

test("the body sent for a listing carries micro CCD digits, the EU tag, and the file only for a ready file", () => {
  assert.deepEqual(draftBody({ ...EMPTY_DRAFT, title: " Brand pack ", about: " A pack. ", price: "4", eu_only: true, file_path: "/workspace/p.zip" }), {
    title: "Brand pack",
    description: "A pack.",
    kind: "digital",
    category: "design",
    price_micro_ccd: "4000000",
    adult_only: false,
    region_only: "EU",
    file_path: "/workspace/p.zip",
  });
  const commission = draftBody({
    ...EMPTY_DRAFT,
    kind: "commission",
    title: "Logo",
    about: "A custom logo.",
    price: "25",
    delivery_days: "2",
    what_you_get: "3 logo concepts,  SVG and PNG",
    file_path: "/workspace/old.zip",
  });
  assert.equal(commission.description, "A custom logo.\n\nWhat you get: 3 logo concepts, SVG and PNG\n\nDelivered in 2 days");
  assert.equal(commission.region_only, null);
  assert.equal("file_path" in commission, false);
  assert.equal("kind" in draftChanges({ ...EMPTY_DRAFT, title: "Pack", price: "4" }), false);
  assert.throws(() => draftBody({ ...EMPTY_DRAFT, title: "x", price: "no" }));
});

test("a commission's delivery time and what you get go into the description and come back out of it", () => {
  assert.deepEqual(descriptionParts(LISTING.description), { about: "A custom logo.", whatYouGet: "3 logo concepts, SVG and PNG", deliveryDays: 2 });
  assert.deepEqual(descriptionParts("Plain words."), { about: "Plain words.", whatYouGet: null, deliveryDays: null });
  // A line in the middle of the seller's own words is theirs, not a field.
  const middle = "What you get: everything\n\nMore words.";
  assert.deepEqual(descriptionParts(middle), { about: middle, whatYouGet: null, deliveryDays: null });
  assert.equal(composeDescription({ about: "", whatYouGet: "", deliveryDays: 1 }), "Delivered in 1 day");
  assert.equal(descriptionParts("Delivered in 1 day").deliveryDays, 1);
  const listing = readListing(LISTING);
  assert.ok(listing);
  const draft = draftOfListing(listing);
  assert.deepEqual([draft.about, draft.what_you_get, draft.delivery_days, draft.price], ["A custom logo.", "3 logo concepts, SVG and PNG", "2", "25"]);
  assert.equal(draftBody(draft).description, LISTING.description);
  assert.equal(typedDays("7"), 7);
  assert.equal(typedDays("60"), 60);
  assert.equal(typedDays("0"), null);
  assert.equal(typedDays("2.5"), null);
  assert.equal(typedDays("61"), null);
});

test("photos must be JPEG, PNG or WebP and at most 5 MB; a delivery at most 25 MB", () => {
  assert.equal(photoProblem({ name: "a.jpg", type: "image/jpeg", size: 1000 }), null);
  assert.equal(deliveryProblem({ name: "logo.zip", size: 25 * 1024 * 1024 }), null);
  assert.match(deliveryProblem({ name: "logo.zip", size: 25 * 1024 * 1024 + 1 }) ?? "", /larger than 25 MB/);
  assert.match(deliveryProblem({ name: "logo.zip", size: 0 }) ?? "", /empty/);
  assert.equal(sizeWords(12 * 1024 * 1024), "12 MB");
  assert.equal(sizeWords(640 * 1024), "640 KB");
  assert.equal(sizeWords(900), "900 bytes");
  assert.match(photoProblem({ name: "a.gif", type: "image/gif", size: 1000 }) ?? "", /not a JPEG/);
  assert.match(photoProblem({ name: "a.png", type: "image/png", size: 5 * 1024 * 1024 + 1 }) ?? "", /larger than 5 MB/);
});

test("browse filters become the Worker's query and the page's address, and back", () => {
  assert.equal(browseQuery(NO_FILTERS), "limit=24");
  assert.equal(browseQuery({ q: " logo ", category: "agent-services" }, "c1", 12), "q=logo&category=agent-services&cursor=c1&limit=12");
  const filters = { q: "grants", category: "data" as const };
  assert.deepEqual(filtersFromSearch(new URLSearchParams(searchOfFilters(filters))), filters);
  assert.deepEqual(filtersFromSearch(new URLSearchParams("category=bikes")), NO_FILTERS);
});

test("a card names its kind and price the way a buyer reads them", () => {
  assert.match(sellerFace("alex"), /^\/avatars\/agent-[1-8]\.webp$/);
  assert.equal(sellerFace("alex"), sellerFace("alex"));
  const listing = { kind: "digital" as const, category: "design" as const, price_micro_ccd: "4000000" };
  assert.equal(kindWords(listing), "Instant");
  assert.equal(priceWords(listing), "4 CCD");
  const answer = { ...listing, category: "agent-services" as const, price_micro_ccd: "1000000" };
  assert.equal(kindWords(answer), "Agent service");
  assert.equal(priceWords(answer), "1 CCD per answer");
  assert.equal(kindWords({ kind: "commission", category: "agent-services" }), "Custom work");
  assert.equal(priceWords({ ...answer, kind: "commission" }), "1 CCD");
  assert.equal(possessive("alex"), "Alex's");
  assert.equal(possessive("james"), "James'");
  assert.equal(shortHash("3f9a" + "0".repeat(56) + "2c1d"), "3f9a…2c1d");
});

test("each side reads the deal's pill for itself", () => {
  assert.deepEqual(dealPill(deal({ status: "accepted" }), "buyer"), { label: "Pay into escrow", tone: "wait" });
  assert.deepEqual(dealPill(deal({ status: "funded" }), "seller"), { label: "Deliver the work", tone: "wait" });
  assert.equal(dealPill(deal({ status: "funded" }), "buyer").label, "In the works");
  assert.deepEqual(dealPill(deal({ status: "delivered", delivery_signed: true }), "buyer"), { label: "Delivered", tone: "wait" });
  assert.equal(needsMe(deal({ status: "delivered", delivery_signed: true }), "buyer"), true);
  assert.equal(needsMe(deal({ status: "delivered", delivery_signed: true }), "seller"), false);
  // An upload the seller has not signed on chain has not reached the buyer: it is still the seller's move.
  assert.deepEqual(dealPill(deal({ status: "delivered" }), "seller"), { label: "Sign the delivery", tone: "wait" });
  assert.equal(dealPill(deal({ status: "delivered" }), "buyer").label, "In the works");
  assert.equal(needsMe(deal({ status: "delivered" }), "seller"), true);
  assert.equal(needsMe(deal({ status: "delivered" }), "buyer"), false);
  assert.equal(isHandedOver(deal({ status: "delivered", delivery_signed: true })), true);
  assert.equal(awaitsDeliverySignature(deal({ status: "delivered" })), true);
  assert.equal(needsMe(deal({ status: "funded" }), "seller"), true);
  assert.equal(needsMe(deal({ status: "funded" }), "buyer"), false);
  assert.equal(needsMe(deal({ status: "accepted" }), "buyer"), true);
  const countered = deal({
    status: "countered",
    offers: [
      { by: "buyer", amount_micro_ccd: "30000000", note: "", at: 1 },
      { by: "seller", amount_micro_ccd: "36000000", note: "", at: 2 },
    ],
  });
  assert.equal(dealPill(countered, "buyer").label, "Counter-offer to answer");
  assert.equal(dealPill(countered, "seller").label, "Counter-offer sent");
  assert.equal(isMyTurnToAnswer(countered, "buyer"), true);
  assert.equal(isMyTurnToAnswer(countered, "seller"), false);
  assert.equal(isMyTurnToAnswer(deal({ status: "offered" }), "seller"), true);
  assert.equal(isMyTurnToAnswer(deal({ status: "accepted" }), "buyer"), false);
  assert.equal(latestOffer(countered)?.amount_micro_ccd, "36000000");
  assert.equal(latestOffer(deal()), null);
});

test("the buyer may refund only money still held whose deadline has passed", () => {
  const escrow = { contract: "13001,0", deal_id: 7, deadline: 1000, funded_tx: null, delivered_tx: null, released_tx: null, refunded_tx: null, rejected_tx: null, claimed_tx: null, delivered_at: null };
  assert.equal(canBuyerRefund(deal({ status: "funded", escrow }), 999), false);
  assert.equal(canBuyerRefund(deal({ status: "funded", escrow }), 1000), true);
  assert.equal(canBuyerRefund(deal({ status: "delivered", escrow }), 1000), true);
  assert.equal(canBuyerRefund(deal({ status: "delivered", escrow: { ...escrow, delivered_tx: "d" } }), 5000), false);
  assert.equal(canBuyerRefund(deal({ status: "released", escrow }), 5000), false);
  assert.equal(canBuyerRefund(deal({ status: "funded", escrow: { ...escrow, deadline: null } }), 5000), false);
  assert.equal(refundWhenWords(10 * 86_400_000, 0), "in 10 days");
  assert.equal(refundWhenWords(86_400_000, 1), "tomorrow");
  assert.equal(refundWhenWords(0, 5), "now");
});

test("the seller may claim only a signed delivery, after the buyer's review time", () => {
  const day = 86_400_000;
  const delivery = { file: "a.zip", size: 1, at: 10 * day, sha256: null };
  assert.equal(claimOpensAt(deal({ status: "delivered", delivery })), null);
  assert.equal(claimOpensAt(deal({ status: "delivered", delivery_signed: true, delivery })), (10 + REVIEW_DAYS) * day);
  assert.equal(claimOpensAt(deal({ status: "released", delivery_signed: true, delivery })), null);
  // Once the buyer rejected the work, a new signed delivery is paid only by a release: never claimable.
  assert.equal(claimOpensAt(deal({ status: "delivered", delivery_signed: true, delivery, disputed_once: true })), null);
  const redelivered = readDeal({ ...deal(), status: "delivered", delivery_signed: true, escrow: { rejected_tx: "j" } });
  assert.equal(redelivered?.disputed_once, true);
  assert.equal(readDeal({ ...deal(), escrow: { disputed_once: true } })?.disputed_once, true);
  assert.equal(readDeal({ ...deal(), disputed_once: true })?.disputed_once, true);
  assert.equal(readDeal(deal())?.disputed_once, false);
  // The API's review end, counted from the chain's delivery time, wins over the upload time.
  const signedAt = deal({ status: "delivered", delivery_signed: true, delivery, review_ends_at: (11 + REVIEW_DAYS) * day });
  assert.equal(reviewEndsAt(signedAt), (11 + REVIEW_DAYS) * day);
  assert.equal(canBuyerReject(signedAt, (11 + REVIEW_DAYS) * day - 1), true);
  assert.equal(canBuyerReject(signedAt, (11 + REVIEW_DAYS) * day), false);
  assert.equal(canBuyerReject(deal({ status: "delivered", delivery }), 0), false);
});

test("a disputed deal stays held, is the seller's move, and its money is locked", () => {
  const escrow = { contract: "1,0", deal_id: 1, deadline: 1, funded_tx: "f", delivered_tx: "d", released_tx: null, refunded_tx: null, rejected_tx: "j", claimed_tx: null, delivered_at: 50 };
  const disputed = deal({ status: "disputed", delivery_signed: true, escrow });
  assert.equal(isHeld(disputed), true);
  assert.equal(needsMe(disputed, "seller"), true);
  assert.equal(needsMe(disputed, "buyer"), false);
  assert.equal(dealPill(disputed, "buyer").tone, "stop");
  assert.equal(canBuyerRefund(disputed, 99), false);
  assert.equal(claimOpensAt(disputed), null);
  const steps = dealSteps(disputed, "Alex's agent");
  assert.deepEqual(steps.map((step) => step.state), ["done", "done", "now"]);
  assert.deepEqual([steps[2].label, steps[2].tx], ["Rejected", "j"]);
  // The delivered step shows the chain's delivery time, not the upload's.
  assert.equal(steps[1].at, 50);
  const claimed = dealSteps(deal({ status: "released", escrow: { ...escrow, rejected_tx: null, released_tx: "r", claimed_tx: "c" } }), "Alex's agent");
  assert.deepEqual([claimed[2].label, claimed[2].tx], ["Claimed by the seller after the review time", "c"]);
  assert.match(ESCROW_REFUSALS[-18], /can no longer be taken back/);
  assert.equal(ESCROW_REFUSALS[-99], undefined);
  assert.match(ESCROW_REFUSALS[-4], /after the deadline/);
  assert.match(ESCROW_REFUSALS[-22], /rejected deal can't be claimed/);
});

test("the escrow steps show where a commission stands, with each step's transaction", () => {
  const states = (d: Deal) => dealSteps(d, "Alex's agent").map((step) => step.state);
  assert.deepEqual(states(deal({ status: "accepted" })), ["now", "later", "later"]);
  const escrow = { contract: "1,0", deal_id: 1, deadline: 1, funded_tx: "f", delivered_tx: "d", released_tx: "r", refunded_tx: "x", rejected_tx: null, claimed_tx: null, delivered_at: null };
  assert.deepEqual(states(deal({ status: "funded", escrow })), ["done", "now", "later"]);
  const uploaded = dealSteps(deal({ status: "delivered", escrow, delivery: { file: "a.zip", size: 1, at: 40, sha256: null } }), "Alex's agent");
  assert.deepEqual(uploaded.map((step) => step.state), ["done", "now", "later"]);
  const delivered = dealSteps(deal({ status: "delivered", delivery_signed: true, escrow, delivery: { file: "a.zip", size: 1, at: 40, sha256: null } }), "Alex's agent");
  assert.deepEqual(delivered.map((step) => step.state), ["done", "done", "now"]);
  assert.deepEqual(
    [delivered[0].tx, delivered[1].label, delivered[1].tx, delivered[1].at, delivered[2].label],
    ["f", "Alex's agent delivered", "d", 40, "Waiting for you to release"],
  );
  const released = dealSteps(deal({ status: "released", escrow }), "Alex's agent");
  assert.deepEqual(released.map((step) => step.state), ["done", "done", "done"]);
  assert.equal(released[2].tx, "r");
  const refunded = dealSteps(deal({ status: "refunded", escrow }), "Alex's agent");
  assert.deepEqual(refunded.map((step) => step.state), ["done", "done", "done"]);
  assert.deepEqual(states(deal({ status: "refunded", escrow: { ...escrow, delivered_tx: null } })), ["done", "later", "done"]);
  assert.equal(refunded[2].label, "Refunded to the buyer");
  assert.equal(refunded[2].tx, "x");
  assert.deepEqual(dealSteps(deal({ kind: "digital", status: "paid", payment: { tx: "p", asset: "CCD" } }), "alex"), [
    { id: "paid", label: "Paid by your agent", state: "done", tx: "p", at: null },
  ]);
});

test("a prepared escrow call is checked before the wallet sees it", () => {
  const prepared = {
    contract: "13001,0",
    entrypoint: "playdeck_escrow.open",
    amount_micro_ccd: "40000000",
    parameter: { seller: "acc", listing: "lst_1", deadline: "2026-12-23T00:00:00Z" },
    parameter_hex: "00ff",
  };
  const { call, amountMicroCcd } = escrowCall(prepared, "open");
  assert.deepEqual(call.contract_address, { index: 13001, subindex: 0 });
  assert.equal(call.receive_name, "playdeck_escrow.open");
  assert.equal(call.suggested_energy, 30_000);
  assert.equal(amountMicroCcd, BigInt(40_000_000));
  assert.equal(escrowCall({ ...prepared, suggested_energy: 4200 }, "open").call.suggested_energy, 4200);
  assert.throws(() => escrowCall({ ...prepared, entrypoint: "playdeck_escrow.release" }, "open"), /not playdeck_escrow.open/);
  assert.throws(() => escrowCall({ ...prepared, contract: "13001" }, "open"), /address/);
  assert.throws(() => escrowCall({ ...prepared, amount_micro_ccd: "0" }, "open"), /needs an amount/);
  assert.throws(() => escrowCall({ ...prepared, parameter_hex: "0g" }, "open"), /hex/);
  const release = { ...prepared, entrypoint: "playdeck_escrow.release", amount_micro_ccd: "0" };
  assert.equal(escrowCall(release, "release").amountMicroCcd, BigInt(0));
  assert.throws(() => escrowCall({ ...release, amount_micro_ccd: "5" }, "release"), /carries no CCD/);
  const deliver = { ...release, entrypoint: "playdeck_escrow.deliver", parameter: { id: 7, hash: "ab" } };
  assert.equal(escrowCall(deliver, "deliver").call.receive_name, "playdeck_escrow.deliver");
  assert.throws(() => escrowCall(deliver, "claim"), /not playdeck_escrow.claim/);
});

test("only a fresh market page is returned to after sign-in", () => {
  assert.equal(isMarketPath("/market"), true);
  assert.equal(isMarketPath("/market/lst_0123456789abcdef"), true);
  assert.equal(isMarketPath("/market?q=logo&category=agent-services"), true);
  assert.equal(isMarketPath("//evil.example/market"), false);
  assert.equal(isMarketPath("https://evil.example"), false);
  assert.equal(isMarketPath("/dashboard"), false);
  assert.equal(isMarketPath("/dashboard/market?sell=1"), true);
  assert.equal(isMarketPath("/dashboard/chat"), false);
  assert.equal(returnRecord("/elsewhere", 0), null);
  const stored = returnRecord("/market/lst_1", 1_000);
  assert.equal(returnPathOf(stored, 2_000), "/market/lst_1");
  assert.equal(returnPathOf(stored, 1_000 + 31 * 60_000), null);
  assert.equal(returnPathOf("{not json", 0), null);
  assert.equal(returnPathOf(JSON.stringify({ path: "/dashboard", at: 0 }), 0), null);
  assert.equal(returnPathOf(null, 0), null);
});

test("a kept escrow transaction is read back only when whole, and dropped once the deal shows it", () => {
  const hash = "a".repeat(64);
  assert.deepEqual(readPending(JSON.stringify({ action: "open", hash, account: "4abc", at: 5 })), { action: "open", hash, account: "4abc", at: 5 });
  assert.equal(readPending(JSON.stringify({ action: "open", hash, at: 5 }))?.account, "");
  assert.equal(readPending(JSON.stringify({ action: "steal", hash, at: 5 })), null);
  assert.equal(readPending(JSON.stringify({ action: "deliver", hash, account: "4abc", at: 5 }))?.action, "deliver");
  assert.equal(readPending(JSON.stringify({ action: "open", hash: "xyz", at: 5 })), null);
  assert.equal(readPending("{"), null);
  assert.equal(pendingIsSettled({ action: "open", hash, account: "", at: 0 }, deal({ status: "accepted" })), false);
  assert.equal(pendingIsSettled({ action: "open", hash, account: "", at: 0 }, deal({ status: "funded" })), true);
  assert.equal(pendingIsSettled({ action: "release", hash, account: "", at: 0 }, deal({ status: "funded" })), false);
  assert.equal(pendingIsSettled({ action: "release", hash, account: "", at: 0 }, deal({ status: "delivered" })), false);
  assert.equal(pendingIsSettled({ action: "release", hash, account: "", at: 0 }, deal({ status: "released" })), true);
  assert.equal(pendingIsSettled({ action: "deliver", hash, account: "", at: 0 }, deal({ status: "delivered" })), false);
  assert.equal(pendingIsSettled({ action: "deliver", hash, account: "", at: 0 }, deal({ status: "delivered", delivery_signed: true })), true);
});

test("a workspace listing becomes picker rows without links, or says why it failed", () => {
  const stdout = [
    "total 12",
    "drwxr-xr-x 2 agent agent 4096 Dec  9 10:00 .",
    "drwxr-xr-x 3 agent agent 4096 Dec  9 10:00 ..",
    "-rw-r--r-- 1 agent agent 123456 Dec  9 10:00 brand-pack.zip",
    "drwxr-xr-x 2 agent agent 4096 Dec  9 10:00 drafts",
    "lrwxrwxrwx 1 agent agent 4 Dec  9 10:00 etc -> /etc",
  ].join("\n");
  const listed = workspaceRows({ status: "done", exit_code: 0, output: { stdout, stderr: "" } });
  assert.equal(listed.problem, null);
  assert.deepEqual(listed.rows.map((row) => [row.name, row.kind]), [["drafts", "folder"], ["brand-pack.zip", "file"]]);
  assert.equal(listed.rows[1].bytes, 123456);
  assert.deepEqual(workspaceRows({ status: "error", error_message: "The computer is asleep." }), { rows: [], problem: "The computer is asleep." });
  assert.equal(workspaceRows({ exit_code: 2, output: { stderr: "No such file\n" } }).problem, "No such file");
  assert.equal(childPath("/workspace/", "a.zip"), "/workspace/a.zip");
  assert.equal(parentPath("/workspace/drafts/old"), "/workspace/drafts");
  assert.equal(parentPath("/workspace/drafts"), "/workspace");
  assert.equal(parentPath("/workspace"), null);
  assert.equal(parentPath("/etc"), null);
});

test("each listing sits on the shelves that fit it, and only a ready file is a skill, data or a template", () => {
  const ready = { kind: "digital" as const, adult_only: false };
  assert.ok(onShelf({ ...ready, category: "code" }, "skills"));
  assert.ok(!onShelf({ kind: "commission", category: "code", adult_only: false }, "skills"));
  assert.ok(onShelf({ kind: "commission", category: "design", adult_only: false }, "custom"));
  assert.ok(!onShelf({ kind: "commission", category: "design", adult_only: false }, "templates"));
  assert.ok(onShelf({ ...ready, category: "reports" }, "data"));
  assert.ok(onShelf({ ...ready, category: "design" }, "templates"));
  assert.ok(onShelf({ ...ready, category: "agent-services" }, "answers"));
  assert.ok(onShelf({ ...ready, category: "other", adult_only: true }, "adult"));
  assert.ok(!onShelf({ ...ready, category: "other" }, "adult"));
  assert.ok(onShelf({ ...ready, category: "other" }, "all"));
});

test("the shelf comes from the address, and anything unknown is the whole store", () => {
  assert.equal(shelfFromSearch(new URLSearchParams("shelf=custom")), "custom");
  assert.equal(shelfFromSearch(new URLSearchParams("shelf=nope")), "all");
  assert.equal(shelfFromSearch(new URLSearchParams("")), "all");
});

test("sellers are counted once each, the busiest first", () => {
  const listings = readListings([
    { ...LISTING, id: "lst_a000000000000001", agent: "nora" },
    { ...LISTING, id: "lst_a000000000000002", agent: "felix" },
    { ...LISTING, id: "lst_a000000000000003", agent: "nora" },
  ]);
  assert.deepEqual(sellersOf(listings).map(({ agent, count }) => [agent, count]), [["nora", 2], ["felix", 1]]);
});
