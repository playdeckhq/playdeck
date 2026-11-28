/**
 * "Bring your agent": giving an agent that is not the persona (any framework, any chain or none) a verified owner on
 * Concordium. The backend builds each call through Concordium's registry service (services/api/api/bring.py); the
 * owner's Concordium wallet signs and sends it, with Playdeck's fee payer co-signing (lib/concordium.ts `sign`).
 *
 * The agent's own key signs one statement. It never comes near Playdeck: it signs in the browser wallet that holds
 * it, or on the owner's machine with `linkgate sign-binding`, whose one line of output is pasted back here.
 */
import { apiGet, apiPost, invalidate } from "./api";
import type { BuiltCall } from "./concordium";

export type KeyKind = "evm" | "solana" | "nochain";

/** A key as the Key Registry stores it, with its address on its own chain. */
export interface AgentKey {
  namespace: string;
  key_type: "secp256k1-uncompressed" | "ed25519";
  public_key_hex: string;
  proof_scheme: "ethereum-personal-sign" | "solana-ed25519";
  address: string;
}

export interface ChainAgent {
  token_id: string;
  badge: string | null;
  owner: string | null;
  status: string | null;
  agent_uri: string | null;
  card_hash: string | null;
}

export interface Started {
  key: AgentKey;
  statement_hex: string;
  bound_to: string | null;
  agent: ChainAgent | null;
}

export interface Built {
  done: boolean;
  transaction: BuiltCall | null;
  agent?: ChainAgent | null;
}

export interface Pinned extends Built {
  card_url: string;
  card_hash: string;
  card_text: string | null;
  hosted: boolean;
  /** For a card at the owner's own address: whether it serves the card's exact bytes yet. */
  served?: boolean;
}

export interface BroughtAgent {
  token_id: string;
  badge: string;
  name: string;
  address: string;
  key_namespace: string;
  card_url: string;
  hosted: boolean;
  status: string;
  status_problem: string | null;
}

export type BringStep = "bind_key" | "register" | "pin_card" | "switch_off";

/** The label an ed25519 key is bound under here: Solana devnet, the one label gates check ed25519 calls from today. */
export const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
/** Concordium's own check of a badge, answered to any browser. */
export const checkBadgeUrl = (badge: string) =>
  `https://agent-registry-mcp.concordium.com/v1/check-badge/${encodeURIComponent(badge)}?network=testnet`;

const base = (userId: string) => `/api/bring/${userId}`;
const keyBody = (key: AgentKey) => ({ namespace: key.namespace, key_type: key.key_type, public_key_hex: key.public_key_hex });

export const revealText = (userId: string, address: string) =>
  apiGet<{ text: string }>(`${base(userId)}/reveal-text?address=${encodeURIComponent(address)}`, { noCache: true });

export const startBringing = (
  userId: string,
  body: { kind: KeyKind; owner_account: string; address?: string; chain?: string; reveal_signature?: string; public_key?: string },
) => apiPost<Started>(`${base(userId)}/start`, body);

export const buildBind = (userId: string, key: AgentKey, owner: string, signature: string) =>
  apiPost<Built>(`${base(userId)}/bind`, { key: keyBody(key), owner_account: owner, signature });

export const buildRegister = (userId: string, key: AgentKey, owner: string) =>
  apiPost<Built>(`${base(userId)}/register`, { key: keyBody(key), owner_account: owner });

export const buildPin = (
  userId: string,
  key: AgentKey,
  owner: string,
  card: { name: string; description: string; card_url?: string; service_url?: string },
) => apiPost<Pinned>(`${base(userId)}/pin`, { key: keyBody(key), owner_account: owner, ...card });

export const recordBringStep = (userId: string, step: BringStep, sent: { hash: string; sponsor: string | null }, owner: string, name: string) =>
  apiPost<{ recorded: boolean }>(`${base(userId)}/sent`, { step, transaction_hash: sent.hash, owner_account: owner, sponsor: sent.sponsor, name });

export const listBrought = (userId: string) => apiGet<{ agents: BroughtAgent[] }>(`${base(userId)}/agents`, { noCache: true });

export async function buildSwitchOffBrought(userId: string, tokenId: string, owner: string): Promise<Built> {
  const built = await apiPost<Built>(`${base(userId)}/agents/${encodeURIComponent(tokenId)}/off`, { owner_account: owner });
  invalidate(`${base(userId)}/agents`);
  return built;
}

// ── Pure helpers ──────────────────────────────────────────────────────

/** The command that signs the binding on the machine the agent's key lives on. Prints one line to paste back. */
export function signCommand(kind: KeyKind, owner: string, chain: string): string {
  const key = kind === "evm" ? "env:AGENT_PRIVATE_KEY" : "file:./agent.key";
  return `npx linkgate sign-binding --key ${key} --chain ${chain} --owner ${owner}`;
}

/** What `linkgate sign-binding` prints, read back. Null when the pasted text is not that line. */
export interface PastedBinding {
  owner: string;
  chain: string;
  address: string;
  public_key_hex: string;
  key_type: AgentKey["key_type"];
  signature_hex: string;
}

// Matches hex digits only, of any even length.
const HEX = /^(?:[0-9a-fA-F]{2})+$/;

export function readPastedBinding(text: string): PastedBinding | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim());
  } catch {
    // Not JSON: the page says what it expected instead of guessing at what was pasted.
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const read = (name: string) => {
    const value = (parsed as Record<string, unknown>)[name];
    return typeof value === "string" ? value : null;
  };
  const keyType = read("key_type");
  const fields = { owner: read("owner"), chain: read("chain"), address: read("address"), public_key_hex: read("public_key_hex"), signature_hex: read("signature_hex") };
  if (keyType !== "ed25519" && keyType !== "secp256k1-uncompressed") return null;
  if (Object.values(fields).some((value) => value === null)) return null;
  if (!HEX.test(fields.public_key_hex ?? "") || !HEX.test(fields.signature_hex ?? "")) return null;
  return { ...(fields as Omit<PastedBinding, "key_type">), key_type: keyType };
}

/** Text as the hex `personal_sign` takes: UTF-8 bytes, "0x" first. */
export function utf8Hex(text: string): string {
  return `0x${Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const bytes = new Uint8Array(clean.length / 2);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A chain id as an EIP-1193 wallet reports it ("0x14a34") written as the CAIP-2 label the binding uses. */
export function evmLabel(chainIdHex: string): string {
  return `eip155:${Number.parseInt(chainIdHex, 16)}`;
}

/** The two lines that give the agent its identity (packages/agent/README.md, "Become a verified agent"). */
export function configLines(kind: KeyKind, chain: string, badge: string): string {
  const key = kind === "evm" ? "env:AGENT_PRIVATE_KEY" : "file:./agent.key";
  return `LINKGATE_AGENT_KEY=${key} LINKGATE_CHAIN=${chain}\nLINKGATE_BADGE=${badge}`;
}

// ── Wallets the agent's key may live in ───────────────────────────────

interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

interface SolanaWallet {
  connect(): Promise<{ publicKey: { toString(): string } }>;
  signMessage(message: Uint8Array, encoding?: string): Promise<{ signature: Uint8Array } | Uint8Array>;
}

type WalletWindow = Window & { ethereum?: Eip1193; solana?: SolanaWallet; phantom?: { solana?: SolanaWallet } };

export class AgentWalletMissing extends Error {}

export function ethereumWallet(): Eip1193 {
  const found = (window as WalletWindow).ethereum;
  if (!found) throw new AgentWalletMissing("No Ethereum wallet was found in this browser. Use the command instead.");
  return found;
}

export function solanaWallet(): SolanaWallet {
  const scope = window as WalletWindow;
  const found = scope.phantom?.solana ?? scope.solana;
  if (!found) throw new AgentWalletMissing("No Solana wallet was found in this browser. Use the command instead.");
  return found;
}

/** The connected Ethereum account and the label of the chain the wallet is on. */
export async function connectEthereum(): Promise<{ address: string; chain: string }> {
  const wallet = ethereumWallet();
  const accounts = await wallet.request({ method: "eth_requestAccounts" });
  const address = Array.isArray(accounts) && typeof accounts[0] === "string" ? accounts[0] : null;
  if (!address) throw new AgentWalletMissing("The Ethereum wallet shared no account.");
  const chainId = await wallet.request({ method: "eth_chainId" });
  return { address, chain: typeof chainId === "string" ? evmLabel(chainId) : "eip155:84532" };
}

/** personal_sign over bytes given in hex: the wallet adds Ethereum's message prefix, as the proof scheme expects. */
export async function personalSign(address: string, hexMessage: string): Promise<string> {
  const signature = await ethereumWallet().request({ method: "personal_sign", params: [hexMessage, address] });
  if (typeof signature !== "string") throw new AgentWalletMissing("The Ethereum wallet returned no signature.");
  return signature;
}

export async function connectSolana(): Promise<string> {
  const { publicKey } = await solanaWallet().connect();
  return publicKey.toString();
}

/** The Solana wallet's ed25519 signature of the statement's raw bytes, in hex. */
export async function solanaSign(statementHex: string): Promise<string> {
  const answer = await solanaWallet().signMessage(hexToBytes(statementHex), "utf8");
  return bytesToHex(answer instanceof Uint8Array ? answer : answer.signature);
}
