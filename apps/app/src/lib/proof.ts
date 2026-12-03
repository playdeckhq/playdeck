/**
 * The judge page (/proof): checks a stranger can run with no wallet and no key.
 *
 * Verified by Concordium, straight from the visitor's browser: the Agent Registry entry, Concordium's own
 * badge check and the Key Registry binding. Concordium's registry service answers browsers from any site
 * (it sends `Access-Control-Allow-Origin: *`, checked 22 Nov 2026), so these answers never pass through
 * Playdeck. Asserted by Playdeck, through its own API: the newest receipt anchor (the gateway reads the
 * transaction back from a Concordium node) and the vault's attestation. Each line says which.
 */
import { explorerAccount, explorerContract, explorerTransaction, isAccountAddress } from "./explorer";
import { fetchVerification, linkHref, type VerifyCheck } from "./verify";

// The proof page and its data import these from here.
export { explorerAccount, explorerContract, explorerTransaction };

export const REGISTRY_SERVICE = "https://agent-registry-mcp.concordium.com";
export const NETWORK = "testnet";

/** The Playdeck every check on the page is run against: agent 1259, whose card names this user id. */
export const DEMO_USER_ID = process.env.NEXT_PUBLIC_PROOF_USER_ID || "d5db3742-7e69-46fb-8b6d-411e4d477efe";
export const DEMO_AGENT = "1259";
/** The same owner's agent, switched off on chain on 19 Nov 2026: the refusal next to the pass. */
export const REVOKED_AGENT = "1277";
/** Agents whose keys live on other chains, bound to their owner on Concordium with one command each. */
export const OUTSIDE_AGENTS = ["1275", "1276"] as const;

export type Status = "pass" | "fail" | "unavailable";
/** "direct": the browser asked Concordium's service itself. "playdeck": the answer came through Playdeck's API. */
export type Route = "direct" | "playdeck";

export interface ProofLink {
  label: string;
  url: string;
}

export interface ProofLine {
  id: string;
  label: string;
  status: Status;
  evidence: string;
  source: string;
  route: Route;
  link: ProofLink | null;
}

export interface AgentProof {
  agentId: string;
  badge: string | null;
  status: string | null;
  owner: string | null;
  /** CAIP-2 namespace of the agent's own key, such as eip155:84532. Null once the entry is revoked. */
  keyNamespace: string | null;
  lines: ProofLine[];
}

export const SOURCE_REGISTRY = "Concordium's registry service, read from your browser";
export const SOURCE_BADGE = "Concordium's own badge check, read from your browser";
export const SOURCE_KEYS = "Concordium's Key Registry (CIS-8), read from your browser";

// Chains named only where a run is recorded: agent 1275's key (Base Sepolia) and agent 1276's (Solana devnet).
const CHAIN_NAMES: Record<string, string> = {
  "eip155:84532": "Base Sepolia",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": "Solana devnet",
};

export function chainName(namespace: string): string {
  return CHAIN_NAMES[namespace] ?? namespace;
}

export function badgeCheckUrl(badge: string): string {
  return `${REGISTRY_SERVICE}/v1/check-badge/${encodeURIComponent(badge)}?network=${NETWORK}`;
}

export function short(value: string, keep = 8): string {
  return value.length > keep * 2 + 1 ? `${value.slice(0, keep)}…${value.slice(-4)}` : value;
}

// ── Concordium's registry service, called from the browser ───────────

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: Json | undefined): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

async function readJson(res: Response, what: string): Promise<Json> {
  if (!res.ok) throw new Error(`${what} answered ${res.status}`);
  return (await res.json()) as Json;
}

/** One tool of the registry's MCP endpoint (JSON-RPC over HTTP). The reply may come as a server-sent event. */
async function registryTool(tool: string, args: JsonObject, signal?: AbortSignal): Promise<Json> {
  const res = await fetch(`${REGISTRY_SERVICE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: { network: NETWORK, ...args } } }),
    cache: "no-store",
    signal,
  });
  if (!res.ok) throw new Error(`the registry service answered ${res.status} to ${tool}`);
  const raw = await res.text();
  const event = raw.split("\n").find((line) => line.startsWith("data:"));
  const envelope = JSON.parse(event ? event.slice("data:".length) : raw) as Json;
  if (!isObject(envelope)) throw new Error(`${tool}: the answer is not JSON-RPC`);
  if (isObject(envelope.error)) throw new Error(`${tool}: ${text(envelope.error.message) ?? "error"}`);
  const result = isObject(envelope.result) ? envelope.result : null;
  const content = result && Array.isArray(result.content) ? result.content[0] : null;
  const body = isObject(content) ? text(content.text) : null;
  if (body === null) throw new Error(`${tool} returned nothing`);
  if (result?.isError === true) throw new Error(`${tool}: ${body.slice(0, 200)}`);
  return JSON.parse(body) as Json;
}

function unreachable(id: string, label: string, source: string, error: unknown): ProofLine {
  console.info(`proof: ${label} could not be read`, error);
  const reason = error instanceof Error ? error.message : "no answer";
  return { id, label, status: "unavailable", evidence: `Your browser could not reach it (${reason}).`, source, route: "direct", link: null };
}

function eventTransaction(history: Json, name: string): string | null {
  if (!isObject(history) || !Array.isArray(history.events)) return null;
  const events = history.events.filter((event): event is JsonObject => isObject(event) && event.event_name === name);
  const last = events[events.length - 1];
  return last ? text(last.tx_hash) : null;
}

function registryLine(agentId: string, agent: JsonObject, history: Json): ProofLine {
  const status = text(agent.status);
  const owner = text(agent.owner_account) ?? "an unknown account";
  if (status === "Active") {
    const registered = eventTransaction(history, "Registered");
    return {
      id: "registry",
      label: "Agent Registry entry",
      status: "pass",
      evidence: `Agent ${agentId} is Active, owned by ${short(owner)}.`,
      source: SOURCE_REGISTRY,
      route: "direct",
      link: registered ? { label: "Registration transaction", url: explorerTransaction(registered) } : null,
    };
  }
  const revoked = eventTransaction(history, "Revoked");
  const when = text(agent.revoked_at)?.slice(0, 16).replace("T", " ");
  const reason = text(agent.revocation_reason);
  return {
    id: "registry",
    label: "Agent Registry entry",
    status: "fail",
    evidence: `Agent ${agentId} is ${status ?? "not found"} on chain${when ? ` since ${when} UTC` : ""}${reason ? `: "${reason}"` : ""}.`,
    source: SOURCE_REGISTRY,
    route: "direct",
    link: revoked ? { label: "Switch-off transaction", url: explorerTransaction(revoked) } : null,
  };
}

function issueText(issue: Json): string | null {
  if (typeof issue === "string") return issue;
  return isObject(issue) ? text(issue.message) : null;
}

async function badgeLine(badge: string): Promise<ProofLine> {
  const label = "Concordium's badge check";
  try {
    const verdict = await readJson(await fetch(badgeCheckUrl(badge), { cache: "no-store" }), "the badge check");
    if (!isObject(verdict)) throw new Error("the badge check did not answer with an object");
    const link = { label: "Raw verdict (JSON)", url: badgeCheckUrl(badge) };
    if (verdict.badge_valid === true) {
      const checks = isObject(verdict.checks) ? Object.values(verdict.checks).filter((value) => value === true).length : 0;
      return { id: "badge", label, status: "pass", evidence: `Badge ${badge} is valid: ${checks} checks passed, no issues.`, source: SOURCE_BADGE, route: "direct", link };
    }
    const issues = Array.isArray(verdict.issues) ? verdict.issues.map(issueText).filter((issue): issue is string => issue !== null) : [];
    return {
      id: "badge",
      label,
      status: "fail",
      evidence: `Badge ${badge} is not valid: ${issues.join("; ") || "no reason given"}.`,
      source: SOURCE_BADGE,
      route: "direct",
      link,
    };
  } catch (error) {
    return unreachable("badge", label, SOURCE_BADGE, error);
  }
}

async function bindingLine(agent: JsonObject): Promise<ProofLine> {
  const label = "Key binding";
  const reference = isObject(agent.external_reference) ? agent.external_reference : null;
  const key = reference && isObject(reference.key) ? reference.key : null;
  const link = { label: "Key Registry contract", url: explorerContract(12801) };
  if (!key) {
    return {
      id: "binding",
      label,
      status: "fail",
      evidence: "The entry points at no key: switching an agent off clears its key reference, so no key speaks for it.",
      source: SOURCE_KEYS,
      route: "direct",
      link,
    };
  }
  try {
    const binding = await registryTool("owner_of_key", { external_key: key });
    const owner = isObject(binding) ? text(binding.owner) : null;
    const bindingStatus = isObject(binding) ? text(binding.status) : null;
    const namespace = text(key.namespace) ?? "another chain";
    if (owner && owner === text(agent.owner_account) && bindingStatus === "Active") {
      return {
        id: "binding",
        label,
        status: "pass",
        evidence: `The agent's ${chainName(namespace)} key is bound to the same owner, ${short(owner)}.`,
        source: SOURCE_KEYS,
        route: "direct",
        link,
      };
    }
    return {
      id: "binding",
      label,
      status: "fail",
      evidence: owner ? `The key is bound to ${short(owner)}, not to the agent's owner.` : "No active binding for this key.",
      source: SOURCE_KEYS,
      route: "direct",
      link,
    };
  } catch (error) {
    return unreachable("binding", label, SOURCE_KEYS, error);
  }
}

/** The registry entry, Concordium's badge check and the key binding for one agent, all asked from the browser. */
export async function checkAgent(agentId: string): Promise<AgentProof> {
  let agent: Json;
  let history: Json = null;
  try {
    [agent, history] = await Promise.all([
      registryTool("agent_of", { token_id: agentId }),
      registryTool("agent_history", { token_id: agentId }).catch((error: unknown) => {
        // The history only supplies transaction links; the checks stand without it.
        console.info("proof: agent history unavailable", error);
        return null;
      }),
    ]);
  } catch (error) {
    return {
      agentId,
      badge: null,
      status: null,
      owner: null,
      keyNamespace: null,
      lines: [unreachable("registry", "Agent Registry entry", SOURCE_REGISTRY, error)],
    };
  }
  if (!isObject(agent)) {
    const missing: ProofLine = {
      id: "registry",
      label: "Agent Registry entry",
      status: "fail",
      evidence: `No agent ${agentId} in the registry.`,
      source: SOURCE_REGISTRY,
      route: "direct",
      link: null,
    };
    return { agentId, badge: null, status: null, owner: null, keyNamespace: null, lines: [missing] };
  }
  const badge = text(agent.token_address);
  const reference = isObject(agent.external_reference) ? agent.external_reference : null;
  const key = reference && isObject(reference.key) ? reference.key : null;
  const [badgeResult, bindingResult] = await Promise.all([badge ? badgeLine(badge) : null, bindingLine(agent)]);
  return {
    agentId,
    badge,
    status: text(agent.status),
    owner: text(agent.owner_account),
    keyNamespace: key ? text(key.namespace) : null,
    lines: [registryLine(agentId, agent, history), ...(badgeResult ? [badgeResult] : []), bindingResult],
  };
}

/**
 * The account the Agent Registry names as this agent's agentWallet: the one buyers pay. Asked from the browser, as
 * the checks above are, so the answer never passes through Playdeck. Null when the entry names no wallet. Throws when
 * the registry service cannot be asked, has no such agent, or names something that is not a Concordium account.
 */
export async function registeredWalletOf(agentId: string, signal?: AbortSignal): Promise<string | null> {
  const agent = await registryTool("agent_of", { token_id: agentId }, signal);
  if (!isObject(agent)) throw new Error(`the registry has no agent ${agentId}`);
  const wallet = agent.agent_wallet;
  if (wallet === undefined || wallet === null || wallet === "") return null;
  if (typeof wallet !== "string" || !isAccountAddress(wallet)) throw new Error(`the registry names a wallet for agent ${agentId} that is not an account`);
  return wallet;
}

// ── Through Playdeck: the newest anchor and the vault ────────────────

function fromServer(check: VerifyCheck | undefined, id: string, label: string, source: string): ProofLine {
  if (!check) {
    return { id, label, status: "unavailable", evidence: "Playdeck's API did not report this check.", source, route: "playdeck", link: null };
  }
  return {
    id,
    label,
    status: check.status,
    evidence: check.evidence,
    source,
    route: "playdeck",
    link: check.link ? { label: check.link.label, url: linkHref(check.link) } : null,
  };
}

export async function checkThroughPlaydeck(): Promise<ProofLine[]> {
  const anchorSource = "Playdeck's gate, reading the anchoring transaction back from a Concordium node";
  const vaultSource = "The vault's own attestation, checked by Phala against Intel's roots and by Playdeck against the published code hash";
  try {
    const verification = await fetchVerification(DEMO_USER_ID);
    const byId = new Map(verification.checks.map((check) => [check.id, check]));
    const vault = fromServer(byId.get("vault"), "vault", "Vault proof", vaultSource);
    return [
      fromServer(byId.get("receipts"), "anchor", "Newest receipt anchor", anchorSource),
      // The attestation JSON is the raw evidence whether or not the vault answers right now.
      { ...vault, link: vault.link ?? { label: "Attestation (JSON)", url: linkHref({ label: "", url: "/api/vault/status" }) } },
    ];
  } catch (error) {
    console.info("proof: Playdeck's API did not answer", error);
    const evidence = error instanceof Error ? error.message : "Playdeck's API did not answer.";
    return [
      { id: "anchor", label: "Newest receipt anchor", status: "unavailable", evidence, source: anchorSource, route: "playdeck", link: null },
      { id: "vault", label: "Vault proof", status: "unavailable", evidence, source: vaultSource, route: "playdeck", link: null },
    ];
  }
}
