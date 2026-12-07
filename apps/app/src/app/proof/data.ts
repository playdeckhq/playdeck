/**
 * Everything on /proof that is not checked live: the tour, the components table, the evidence table and the
 * honesty notes. Kept in one file so a row can be moved from "In build" to "Live" by changing one word and
 * adding its evidence.
 *
 * Rule for the components table: a row is "Live" only with an evidence link a stranger can open.
 * Every transaction below was opened on ccdexplorer.io on 22 Nov 2026 and showed "Transaction Success"; the owner-facts
 * proof's record (67df8ee0…), added later, was opened on 8 Dec 2026 and showed the same.
 */
import { DEMO_USER_ID, badgeCheckUrl, explorerAccount, explorerContract, explorerTransaction } from "@/lib/proof";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const SITE = "https://www.playdeck.co";

const DEMO_BADGE = "JyP9YKdMU6vqcwZE7jxPm";
const REVOKED_BADGE = "JyP9YfL2EZuYZBqD7zKZW";
/** The owner account behind agents 1259, 1275, 1276 and 1277: a testnet account holding a test identity. */
export const OWNER_ACCOUNT = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s";

export interface TourStep {
  minutes: number;
  title: string;
  detail: string;
  href: string;
}

export const TOUR: TourStep[] = [
  {
    minutes: 1,
    title: "Press \"Check it now\" below",
    detail: "Your browser asks Concordium about the demo agent, a switched-off agent and two agents from other chains.",
    href: "#check",
  },
  {
    minutes: 1,
    title: "Open Concordium's own verdict on the badge",
    detail: "The raw JSON from Concordium's registry service. Then the same check for the switched-off agent.",
    href: badgeCheckUrl(DEMO_BADGE),
  },
  {
    minutes: 1,
    title: "Open the demo agent's public card and its Verify page",
    detail: "No account needed. The Verify page also checks the Agent Card's signature in your browser.",
    href: `/verify/${DEMO_USER_ID}`,
  },
  {
    minutes: 1,
    title: "Open a receipt anchor on the explorer",
    detail: "The hash of the agent's record of decisions, written to Concordium when the gate starts and every hour while it is awake.",
    href: explorerTransaction("49c28a4aa84bc0e0d6f1384cb699db21050c3aeafd1e069ebb2d54eb788939a6"),
  },
  {
    minutes: 1,
    title: "Read the vault's attestation",
    detail: "The quote, the measured code hash and the verifier's answer, as JSON you can check again yourself.",
    href: `${API}/api/vault/status`,
  },
];

export const PUBLIC_CARD_HREF = `/p/${DEMO_USER_ID}`;
export const REVOKED_BADGE_HREF = badgeCheckUrl(REVOKED_BADGE);

export type ComponentState = "Live" | "In build";

export interface ComponentRow {
  part: string;
  use: string;
  state: ComponentState;
  evidence: { label: string; url: string } | null;
}

export const COMPONENTS: ComponentRow[] = [
  {
    part: "Agent Registry (CIS-8004)",
    use: "Each agent has an entry owned by its owner's account, with its card's hash pinned.",
    state: "Live",
    evidence: { label: "Agent 1259 registered", url: explorerTransaction("4b7d2d4777e285584ed484e4349363bebe32f4eaca4cf494cba6b35c772d633b") },
  },
  {
    part: "Key Registry (CIS-8)",
    use: "Binds a key from another chain to the owner's account, so an agent from another chain, such as Base Sepolia or Solana devnet, gets an owner without moving.",
    state: "Live",
    evidence: { label: "Solana key bound (agent 1276)", url: explorerTransaction("a5ec9b3bb46d1b0b3001660bbfec4bc072f15347b73c3660c02259e33eab7d24") },
  },
  {
    part: "Concordium Badge and its check",
    use: "The gate asks Concordium about every calling agent before it answers.",
    state: "Live",
    evidence: { label: "Badge check for agent 1259", url: badgeCheckUrl(DEMO_BADGE) },
  },
  {
    part: "Revoke (off switch)",
    use: "The owner switches an agent off on chain; every gate refuses it from then on. Agent 1277 was switched off by its owner's test account (index 19553). Not run yet: a revoke from a real owner's wallet.",
    state: "Live",
    evidence: { label: "Agent 1277 switched off", url: explorerTransaction("d9bb481ab10b014e3a5393b2dfac490ed5d81e124333ec13a70edcc0ee4bae22") },
  },
  {
    part: "registerData anchors",
    use: "The hash of the record of decisions is written to Concordium when the gate starts and every hour while it is awake.",
    state: "Live",
    evidence: { label: "First anchor", url: explorerTransaction("49c28a4aa84bc0e0d6f1384cb699db21050c3aeafd1e069ebb2d54eb788939a6") },
  },
  {
    part: "CCD payments over x402, sponsored fee",
    use: "The agent pays for a service inside its owner's limit, and is paid for a call at its owner's price; a sponsor carries the network fee. Run on 19 Nov between two test accounts of ours (indexes 19553 and 19554), the fee paid by our sponsor account (19555). Not run yet: a payment at the public address, or with another team's agent.",
    state: "Live",
    evidence: { label: "Paid 0.02 CCD", url: explorerTransaction("5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d") },
  },
  {
    part: "Verify and Access (owner facts)",
    use: "A caller's owner proves a fact (18 or older, lives in the EU, EU national) without showing the document, and the gate checks it again on Concordium. Deployed. Run on 4 Dec for agent 1259's test owner, a test account of ours: an \"18 or older\" proof answered by a script in place of a wallet, from a made-up test identity. Step left: the first proof from a real owner's wallet.",
    state: "In build",
    // The proof's record on chain (docs/EVIDENCE.md, row 74). Made by scripts/testnet-owner-proof.mjs, not a wallet,
    // which is why the row stays "In build".
    evidence: { label: "18 or older, test owner, by script", url: explorerTransaction("67df8ee0c8a6b4a677d4f65eacb91ee5f4a902f543e5b7274f945f8cd1f911e1") },
  },
  {
    part: "Sponsored owner transactions",
    use: "Registering, linking an agent and switching off cost the owner nothing: the owner's wallet signs and a sponsor pays the fee. Deployed. Step left: the first one approved in a real owner's wallet.",
    state: "In build",
    evidence: null,
  },
  {
    part: "agentWallet check",
    use: "Before it pays, the agent reads who stands behind a seller and pays only the wallet the seller registered on its agent entry. Deployed. Step left: the first purchase from another team's agent; none has been made.",
    state: "In build",
    evidence: null,
  },
  {
    part: "Euro token (EUDemo)",
    use: "Prices in EUDemo, a test euro token, next to CCD. Deployed. Step left: an account of ours on the token issuer's allow list, then the first payment in it.",
    state: "In build",
    evidence: null,
  },
];

export interface EvidenceRow {
  when: string;
  what: string;
  /** CCD as written on chain, kept as text: an amount is never a float. */
  amount: string | null;
  decidedBy: string;
  transaction: string;
}

// The gate anchors once when it starts and then every hour while it stays awake (services/gateway/src/main.ts). A
// hosted gate sleeps between requests, so the anchors below are not an hour apart, and the words must not say so.
const GATE_ON_ITS_TIMER = "The gate, when it starts and every hour while it is awake";

export const EVIDENCE: EvidenceRow[] = [
  { when: "18 Nov 21:45", what: "Demo agent registered as agent 1259", amount: null, decidedBy: "The owner's account", transaction: "4b7d2d4777e285584ed484e4349363bebe32f4eaca4cf494cba6b35c772d633b" },
  { when: "18 Nov 22:16", what: "Record of decisions anchored", amount: null, decidedBy: GATE_ON_ITS_TIMER, transaction: "49c28a4aa84bc0e0d6f1384cb699db21050c3aeafd1e069ebb2d54eb788939a6" },
  { when: "19 Nov 02:14", what: "Record of decisions anchored", amount: null, decidedBy: GATE_ON_ITS_TIMER, transaction: "b5e69651057921746415c3593df64dcf0a6230a31a86bddbba50013400612db3" },
  { when: "19 Nov 02:34", what: "Paid for one answer, from test account 19553 to test account 19554, both ours; fee sponsored", amount: "0.02 CCD", decidedBy: "A spend limit the owner set", transaction: "5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d" },
  { when: "19 Nov 02:39", what: "Paid for one answer, from test account 19553 to test account 19554, both ours; fee sponsored", amount: "0.02 CCD", decidedBy: "A spend limit the owner set", transaction: "b31074299d1f13f0a473846667fdf21d063acc3d8b8e3fa787db0d8224b330f1" },
  { when: "19 Nov 02:40", what: "Record of decisions anchored", amount: null, decidedBy: GATE_ON_ITS_TIMER, transaction: "3e53980dd76c1ba91de2858bb6ecdd9852c09d7a6d0d1b4c902ea3f2f50d82d2" },
  { when: "19 Nov 03:19", what: "Was paid for a call, from test account 19554 to test account 19553, both ours; fee sponsored", amount: "0.02 CCD", decidedBy: "A price the owner set", transaction: "ede1961a20fa84c5441cdaef44a593274531df5bd7125f580c0fc0881195eb7d" },
  { when: "19 Nov 04:17", what: "Record anchored, covering the payment received", amount: null, decidedBy: GATE_ON_ITS_TIMER, transaction: "06fe930fd1f99fb3db409022e12ee728e0867dc2809e846db32f5ed1dc5448b2" },
  { when: "19 Nov 07:14", what: "Base Sepolia key bound to its owner (agent 1275)", amount: null, decidedBy: "The owner's account", transaction: "636e1e1c828ed064b49ba927d89bacba672637b6eac40b2af68147e2265a134c" },
  { when: "19 Nov 07:15", what: "Agent 1275 registered", amount: null, decidedBy: "The owner's account", transaction: "f3868809e125f305f798737119324f16a389f3bf4264455306715de585874907" },
  { when: "19 Nov 07:16", what: "Agent 1275's card pinned", amount: null, decidedBy: "The owner's account", transaction: "fa81ed2913639062daf85b5811ae8b3e890d91437b3bed0da145b284cf179bd7" },
  { when: "19 Nov 07:30", what: "Solana key bound to its owner (agent 1276)", amount: null, decidedBy: "The owner's account", transaction: "a5ec9b3bb46d1b0b3001660bbfec4bc072f15347b73c3660c02259e33eab7d24" },
  { when: "19 Nov 07:30", what: "Agent 1276 registered", amount: null, decidedBy: "The owner's account", transaction: "562bc2df300f2fd40e4d4d974a971262fdc0f5c1f0a9a60faaa6f82f600f30b8" },
  { when: "19 Nov 07:31", what: "Agent 1276's card pinned", amount: null, decidedBy: "The owner's account", transaction: "bb6e678689fd8593f8cb02006a562e99f81af9dd7bc6c4582c042e646790a40c" },
  { when: "19 Nov 08:01", what: "Agent 1277 registered", amount: null, decidedBy: "The owner's account", transaction: "b802b63a385ad7666cf4e3cf9d1283759bc767d96c8098d506ff05d8d97c3bac" },
  { when: "19 Nov 08:01", what: "Agent 1277 switched off", amount: null, decidedBy: "The owner's account", transaction: "d9bb481ab10b014e3a5393b2dfac490ed5d81e124333ec13a70edcc0ee4bae22" },
];

export const HONESTY: { title: string; body: string }[] = [
  {
    title: "Testnet, test identities",
    body: "Everything here runs on Concordium testnet. The owner account is a testnet account holding a test identity, so a badge says the agent is accountable to that account, not that a real person was checked or that we endorse anyone.",
  },
  {
    title: "Who signed the owner's steps",
    body: "The owner steps above were signed by the owner's testnet account from a key on our machine, not from a browser wallet. In the product, the owner signs in their own wallet and we never hold that key.",
  },
  {
    title: "What the vault holds today",
    body: "Sealed in the vault: the key that wraps the agent's memory, and the agent's own Concordium account. Not in it yet: app tokens (encrypted on our server), the owner's rules and the signing key. The vault runs for demos; when it is stopped, its row says so.",
  },
  {
    title: "What you still trust us for",
    body: "Rows marked \"through Playdeck\" are answered by our servers from public evidence: the anchor and the vault. Each links the raw evidence so you can check it without us. Rows marked \"direct\" never pass through Playdeck.",
  },
  {
    title: "Record-keeping",
    body: "Owners can export their record of decisions shaped for the EU AI Act's logging article. That article's duties for high-risk systems apply from 2 December 2027; nothing here says they apply today.",
  },
];

export const MORE_LINKS = {
  site: SITE,
  ownerAccount: explorerAccount(OWNER_ACCOUNT),
  agentRegistry: explorerContract(12802),
  /** Where anyone holding a receipt's hash asks the gate whether an anchor covers it. Works with the chain screens on or off. */
  receiptCheck: "/receipt",
};
