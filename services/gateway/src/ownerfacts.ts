import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

import type { ConcordiumGRPCClient } from '@concordium/web-sdk';
import type { OwnerFactsCaller, OwnerFactsLookup, OwnerFactsProof } from '@linkgate/gate';

import { OWNER_PROOF_METADATA_KEY, parseOwnerProof, verifyOwnerProof, type OwnerProofCheck } from '../../../packages/agent/src/ownerproof';
import { isPublicAddress, sendToTarget, type TargetLimits } from './target';

// Finds the proof of a caller's owner and checks it. The gate package decides what a proof is worth (right badge,
// recent enough, the facts wanted); this file only brings it in and has Concordium say whether it holds.
//
// Verified by Concordium: everything `verifyOwnerProof` checks, and the pin read from the registry. Asserted by
// nobody: the place a record was fetched from proves nothing by itself, which is why every record is checked in
// full wherever it came from.

/** The header a caller carries its owner's proof in. Also exported by the gate, kept here for the reader. */
const PROOF_HEADER = 'concordium-buyer-proof';
/** Where a proof is served, beside an agent's card or at the root of its host (the path of x402 issue 4182). */
const WELL_KNOWN = '.well-known/concordium-proof.json';
/** A record is about 8 KB. Eight times that leaves room for more statements and stops a host from feeding megabytes. */
const MAX_RECORD_BYTES = 64 * 1024;
/** A caller is waiting while its proof is fetched. A host slower than this is treated as having none. */
const FETCH_TIMEOUT_MS = 5_000;
/**
 * How long a checked record is trusted without asking the node again. The proof itself never changes; what can
 * change is who holds the badge and whether the credential ran out, and ten minutes is how late the door may
 * learn of that.
 */
const CHECK_TTL_MS = 10 * 60 * 1000;
/** How long "this agent serves no proof" is remembered, so a caller without one costs two fetches a minute at most. */
const MISS_TTL_MS = 60 * 1000;
const CONCORDIUM_REGISTRY_SERVICE = 'https://agent-registry-mcp.concordium.com/mcp';

// A caller chooses the address a proof is fetched from, so it must not be able to point the gateway at the
// machines beside it. One list of non-public ranges serves this and the gate URLs (target.ts).
export { isPublicAddress };

export interface PublicFetchOptions {
    /** The addresses a host name stands for. Tests pass their own. */
    resolve?: (host: string) => Promise<string[]>;
    /**
     * Tests only: a certificate authority for their own https server, the addresses they let count as public, and
     * the port it listens on. An address a caller gives must still name no port.
     */
    ca?: string;
    allowAddress?: (address: string) => boolean;
    testPort?: number;
}

/**
 * Fetches a small public JSON file from an address a stranger chose: https on the standard port only, no
 * redirects, every address the name resolves to must be public, and the answer is cut off at a size and a time.
 * Returns `null` for anything else than a 200 that fits.
 *
 * The name is resolved once, and the connection is made to the address that was checked (target.ts), so a name
 * that answers with a public address for the check and a private one afterwards never reaches the private one.
 */
export async function fetchPublicJson(address: string, options: PublicFetchOptions = {}): Promise<string | null> {
    let url: URL;
    try {
        url = new URL(address);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') return null;
    const names = options.resolve;
    const limits: TargetLimits = {
        headersTimeoutMs: FETCH_TIMEOUT_MS,
        totalTimeoutMs: FETCH_TIMEOUT_MS,
        maxResponseBytes: MAX_RECORD_BYTES,
        ...(names === undefined ? {} : { resolve: async (host: string) => (await names(host)).map((found) => ({ address: found, family: isIP(found) })) }),
        ...(options.ca === undefined ? {} : { ca: options.ca }),
        ...(options.allowAddress === undefined ? {} : { allowAddress: options.allowAddress }),
    };
    const to = new URL(url);
    if (options.testPort !== undefined) to.port = String(options.testPort);
    try {
        const response = await sendToTarget({ url: to, method: 'GET', headers: new Headers({ Accept: 'application/json', 'Accept-Encoding': 'identity' }), body: null }, limits);
        if (response.status !== 200) {
            await response.body?.cancel();
            return null;
        }
        // The size cap is counted as the answer streams in; past it the stream fails and the text is never whole.
        return await response.text();
    } catch (cause) {
        // A host that is down, slow, misnamed, private or redirecting has no proof to offer. That is an answer, not a fault.
        console.warn(`owner proof not fetched from ${url.origin}: ${cause instanceof Error ? cause.message : String(cause)}`);
        return null;
    }
}

/** Reads the `owner-proof` pin of an agent from Concordium's registry service: the record anchor it names, or `null`. */
export async function pinnedRecord(tokenId: bigint, send: typeof fetch = fetch): Promise<string | null> {
    const response = await send(CONCORDIUM_REGISTRY_SERVICE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_metadata', arguments: { network: 'testnet', token_id: tokenId.toString(), key: OWNER_PROOF_METADATA_KEY } } }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`the registry service answered ${response.status}`);
    const raw = await response.text();
    // The service may wrap its reply as a server-sent event: the JSON then follows "data:".
    const line = raw.split('\n').find((entry) => entry.startsWith('data:'));
    const envelope = JSON.parse(line === undefined ? raw : line.slice('data:'.length)) as { result?: { content?: { text?: unknown }[] } };
    const text = envelope.result?.content?.[0]?.text;
    const value = typeof text === 'string' ? (JSON.parse(text) as { value_hex?: unknown } | null)?.value_hex : undefined;
    // The pin is the record anchor's transaction hash (64 hex characters) followed by the request's anchor hash.
    return typeof value === 'string' && value.length === 128 ? value.slice(0, 64) : null;
}

export interface OwnerFactsFinderOptions {
    /** Reads the chain for the check. Left out, the check opens its own client to Concordium testnet. */
    grpc?: ConcordiumGRPCClient;
    /** The check itself. Tests pass their own. */
    verify?: (record: unknown) => Promise<OwnerProofCheck>;
    fetchJson?: (address: string) => Promise<string | null>;
    pin?: (tokenId: bigint) => Promise<string | null>;
    /** Clock in milliseconds. Tests pass their own. */
    now?: () => number;
}

interface Checked {
    at: number;
    proof: Omit<OwnerFactsProof, 'source'>;
}

/** The proof a header value carries: the record's address, or the record itself as base64url JSON. */
async function carried(value: string, fetchJson: (address: string) => Promise<string | null>): Promise<string | null> {
    if (value.startsWith('https://')) return fetchJson(value);
    if (value.length > MAX_RECORD_BYTES * 2) return null;
    const text = Buffer.from(value, 'base64url').toString('utf8');
    return text.trimStart().startsWith('{') ? text : null;
}

/** The two places a proof may be served for an agent whose card is at `agentUri`: beside the card, then at the host's root. */
function wellKnownAddresses(agentUri: string | undefined): string[] {
    if (agentUri === undefined || !agentUri.startsWith('https://')) return [];
    try {
        return [...new Set([new URL(WELL_KNOWN, agentUri).href, new URL(`/${WELL_KNOWN}`, agentUri).href])];
    } catch {
        return [];
    }
}

/**
 * The finder the gate is given. Looks for a caller's proof where callers put it, in this order: sent with the
 * request; at the well-known address by the agent's registered card; and, for a record found there, whether the
 * owner pinned it on the agent's registry entry. A record is checked against Concordium once and remembered by
 * the hash of its text.
 */
export function ownerFactsFinder(options: OwnerFactsFinderOptions = {}): OwnerFactsLookup {
    const now = options.now ?? Date.now;
    const fetchJson = options.fetchJson ?? ((address: string) => fetchPublicJson(address));
    const pin = options.pin ?? ((tokenId: bigint) => pinnedRecord(tokenId));
    const verify = options.verify ?? ((record: unknown) => (options.grpc === undefined ? verifyOwnerProof(record) : verifyOwnerProof(record, options.grpc)));
    const checked = new Map<string, Checked>();
    const misses = new Map<string, number>();

    /** `null` for text that is not an owner proof at all, such as another project's file at the same address. */
    async function check(text: string): Promise<Checked['proof'] | null> {
        const key = createHash('sha256').update(text).digest('hex');
        const known = checked.get(key);
        if (known !== undefined && now() - known.at < CHECK_TTL_MS) return known.proof;
        let record: unknown;
        let anchor: string;
        try {
            record = JSON.parse(text) as unknown;
            anchor = parseOwnerProof(record).anchors.record;
        } catch {
            return null;
        }
        const result = await verify(record);
        const failed = result.lines.find((line) => !line.ok)?.id;
        const proof = { ok: result.ok, badge: result.badge, proves: result.proves, provedOn: result.provedOn ?? null, record: anchor, ...(failed === undefined ? {} : { failed }) };
        checked.set(key, { at: now(), proof });
        return proof;
    }

    return async (caller: OwnerFactsCaller, request: Request, why) => {
        const sent = request.headers.get(PROOF_HEADER);
        if (sent !== null) {
            const text = await carried(sent.trim(), fetchJson);
            const proof = text === null ? null : await check(text);
            if (proof !== null) return { ...proof, source: 'request' };
        }
        if (why === 'offered') return null;

        const missedAt = misses.get(caller.badge);
        if (missedAt !== undefined && now() - missedAt < MISS_TTL_MS) return null;
        for (const address of wellKnownAddresses(caller.agentUri)) {
            const text = await fetchJson(address);
            const proof = text === null ? null : await check(text);
            if (proof === null) continue;
            // The pin is the owner saying, on the agent's own registry entry, "this record is mine". It adds
            // nothing to a proof that already checks out, but it is what a stranger starting from the badge
            // alone would look for, so a record that matches it is named as found by the pin.
            const pinned = await pin(caller.tokenId).catch(() => null);
            return { ...proof, source: pinned === proof.record ? 'pin' : 'well-known' };
        }
        misses.set(caller.badge, now());
        return null;
    };
}
