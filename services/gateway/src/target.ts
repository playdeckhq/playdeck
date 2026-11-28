import { lookup as dnsLookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

// Sending a request on to an address an owner typed in. The address is someone else's agent on the internet, but
// the request leaves from inside our network, so each rule here keeps a gate from being turned into a way in:
//
//   - https only, and no user name or password in the address;
//   - every address the host resolves to must be public: no loopback, private, link-local (which includes the
//     cloud metadata address 169.254.169.254), shared, documentation, multicast or reserved range, in IPv4 or IPv6;
//   - the connection is made to the address that was checked, with TLS still checking the certificate against the
//     host name, so a second DNS answer cannot swap in a private address between the check and the connection;
//   - redirects are never followed: the answer is refused, so a target cannot send the gate on to somewhere else;
//   - time limits on the answer's headers and on the whole exchange, and a size limit on the answer, counted as
//     it streams through rather than by holding it in memory.

export type TargetErrorCode = 'not_https' | 'bad_address' | 'blocked_address' | 'unresolvable' | 'unreachable' | 'timeout' | 'too_large' | 'redirected';

export class TargetError extends Error {
    readonly code: TargetErrorCode;

    constructor(code: TargetErrorCode, message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'TargetError';
        this.code = code;
    }
}

// IANA special-purpose registries for IPv4 and IPv6 (RFC 6890 and its updates): every range that is not a public
// unicast address someone on the internet could be reached at.
const BLOCKED = new BlockList();
for (const [network, prefix] of [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
] as const) {
    BLOCKED.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
    ['::', 127],
    ['64:ff9b::', 96],
    ['64:ff9b:1::', 48],
    ['100::', 64],
    ['2001::', 23],
    ['2001:db8::', 32],
    ['2002::', 16],
    ['fc00::', 7],
    ['fe80::', 10],
    ['fec0::', 10],
    ['ff00::', 8],
] as const) {
    BLOCKED.addSubnet(network, prefix, 'ipv6');
}

// Matches an IPv4 address written inside an IPv6 one, "::ffff:" and four dotted numbers, and captures the IPv4 part.
const MAPPED_IPV4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/** True when an address is a public unicast address. */
export function isPublicAddress(address: string): boolean {
    const mapped = MAPPED_IPV4.exec(address)?.[1];
    if (mapped !== undefined) return isPublicAddress(mapped);
    const family = isIP(address);
    if (family === 0) return false;
    return !BLOCKED.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/** Checks an address an owner gave as a gate's target. It must be https, name a host, and carry no secrets. */
export function parseTarget(text: string): URL {
    let url: URL;
    try {
        url = new URL(text.trim());
    } catch (cause) {
        throw new TargetError('bad_address', 'That is not a web address.', { cause });
    }
    if (url.protocol !== 'https:') throw new TargetError('not_https', 'Only https addresses can be put behind a gate.');
    if (url.username !== '' || url.password !== '') throw new TargetError('bad_address', 'An address with a user name or password in it is not used.');
    if (url.search !== '' || url.hash !== '') throw new TargetError('bad_address', 'Give the address without a query or a fragment.');
    return url;
}

export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;

const systemResolver: Resolver = (host) => dnsLookup(host, { all: true, verbatim: true });

/** One address of the host to connect to. Refuses a host with any address that is not public among its answers. */
export async function publicAddressOf(
    host: string,
    resolve: Resolver = systemResolver,
    allowed: (address: string) => boolean = isPublicAddress
): Promise<{ address: string; family: 4 | 6 }> {
    // A URL writes an IPv6 host in brackets.
    const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    const literal = isIP(bare);
    if (literal !== 0) {
        if (!allowed(bare)) throw new TargetError('blocked_address', 'That address is not on the public internet.');
        return { address: bare, family: literal === 4 ? 4 : 6 };
    }
    let answers: { address: string; family: number }[];
    try {
        answers = await resolve(bare);
    } catch (cause) {
        throw new TargetError('unresolvable', `${bare} could not be found.`, { cause });
    }
    const [first] = answers;
    if (first === undefined) throw new TargetError('unresolvable', `${bare} could not be found.`);
    // One private answer among public ones is enough to refuse: which one a later lookup returns is not ours to pick.
    if (answers.some((answer) => !allowed(answer.address))) throw new TargetError('blocked_address', `${bare} points to an address that is not on the public internet.`);
    return { address: first.address, family: first.family === 6 ? 6 : 4 };
}

export interface TargetRequest {
    url: URL;
    method: string;
    headers: Headers;
    body: Uint8Array | null;
}

export interface TargetLimits {
    /** How long the target has to start answering. */
    headersTimeoutMs?: number;
    /** How long a whole exchange may last, a streamed answer included. */
    totalTimeoutMs?: number;
    maxResponseBytes?: number;
    /** Tests only: resolve names their own way, trust their own certificate, and allow their own addresses. */
    resolve?: Resolver;
    ca?: string;
    allowAddress?: (address: string) => boolean;
}

const HEADERS_TIMEOUT_MS = 15_000;
// An MCP answer can be a stream of events while a tool runs. Five minutes covers a long tool, not a held line.
const TOTAL_TIMEOUT_MS = 300_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
// Statuses whose answers carry no body; a Response refuses one.
const NO_BODY = new Set([101, 204, 205, 304]);

function headersOf(message: IncomingMessage): Headers {
    const headers = new Headers();
    for (const [name, value] of Object.entries(message.headers)) {
        if (value === undefined) continue;
        for (const each of Array.isArray(value) ? value : [value]) headers.append(name, each);
    }
    return headers;
}

/**
 * The answer's body as a web stream, failed with `too_large` once more than `maxBytes` have come in. Written by hand
 * rather than with Readable.toWeb: that adapter enqueues chunks still in flight after the stream has failed, which
 * throws outside any caller and would bring the whole gateway down on an answer that is merely too large.
 */
function cappedBody(incoming: IncomingMessage, maxBytes: number): ReadableStream<Uint8Array> {
    let seen = 0;
    let settled = false;
    return new ReadableStream<Uint8Array>({
        start(controller) {
            const fail = (cause: Error): void => {
                if (settled) return;
                settled = true;
                controller.error(cause);
                incoming.destroy();
            };
            incoming.on('data', (chunk: Buffer) => {
                if (settled) return;
                seen += chunk.length;
                if (seen > maxBytes) {
                    fail(new TargetError('too_large', 'The answer from the agent behind the gate was too large.'));
                    return;
                }
                controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
                // Read no faster than the caller takes it, so a fast target and a slow caller do not fill memory.
                if ((controller.desiredSize ?? 0) <= 0) incoming.pause();
            });
            incoming.on('end', () => {
                if (settled) return;
                settled = true;
                controller.close();
            });
            incoming.on('error', (cause) => fail(cause instanceof TargetError ? cause : new TargetError('unreachable', `The answer was cut off: ${cause.message}`, { cause })));
            incoming.on('close', () => fail(new TargetError('unreachable', 'The answer was cut off.')));
        },
        pull() {
            incoming.resume();
        },
        cancel() {
            settled = true;
            incoming.destroy();
        },
    });
}

/** Sends one request to a target under the rules above, and returns its answer as it streams in. Throws TargetError. */
export async function sendToTarget(request: TargetRequest, limits: TargetLimits = {}): Promise<Response> {
    const { url } = request;
    if (url.protocol !== 'https:') throw new TargetError('not_https', 'Only https addresses are reached.');
    const { address, family } = await publicAddressOf(url.hostname, limits.resolve, limits.allowAddress);
    const pinned: LookupFunction = (_host, options, callback) => {
        if (options.all === true) callback(null, [{ address, family }]);
        else callback(null, address, family);
    };
    const maxBytes = limits.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;

    return new Promise<Response>((resolve, reject) => {
        const outgoing = httpsRequest({
            host,
            port: url.port === '' ? 443 : Number(url.port),
            path: `${url.pathname}${url.search}`,
            method: request.method,
            headers: Object.fromEntries(request.headers),
            lookup: pinned,
            // TLS checks the certificate against the name, never against the address connected to.
            ...(isIP(host) === 0 ? { servername: host } : {}),
            ...(limits.ca === undefined ? {} : { ca: limits.ca }),
            // No pooled connection is reused for another target: each request is checked and connected on its own.
            agent: false,
        });
        const headersTimer = setTimeout(
            () => outgoing.destroy(new TargetError('timeout', 'The agent behind the gate did not answer in time.')),
            limits.headersTimeoutMs ?? HEADERS_TIMEOUT_MS
        );
        const totalTimer = setTimeout(
            () => outgoing.destroy(new TargetError('timeout', 'The exchange with the agent behind the gate ran too long.')),
            limits.totalTimeoutMs ?? TOTAL_TIMEOUT_MS
        );
        const done = (): void => {
            clearTimeout(headersTimer);
            clearTimeout(totalTimer);
        };

        outgoing.on('error', (cause) => {
            done();
            reject(cause instanceof TargetError ? cause : new TargetError('unreachable', `The agent behind the gate could not be reached: ${cause.message}`, { cause }));
        });
        outgoing.on('response', (incoming) => {
            clearTimeout(headersTimer);
            const status = incoming.statusCode ?? 502;
            if (status >= 300 && status < 400) {
                done();
                incoming.destroy();
                reject(new TargetError('redirected', 'The agent behind the gate answered with a redirect, which a gate does not follow.'));
                return;
            }
            incoming.on('close', done);
            if (NO_BODY.has(status) || request.method === 'HEAD') {
                incoming.resume();
                resolve(new Response(null, { status, headers: headersOf(incoming) }));
                return;
            }
            resolve(new Response(cappedBody(incoming, maxBytes), { status, headers: headersOf(incoming) }));
        });
        outgoing.end(request.body === null ? undefined : Buffer.from(request.body));
    });
}
