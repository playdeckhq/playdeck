const INSIDE_A_PRIVATE_NETWORK = 'This address is inside a private network. Add its host to the allowed hosts to call it.';

// Matches a dotted IPv4 address (four decimal parts, as the URL parser and a name lookup write one), capturing the parts.
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Every address a name resolves to, as node:dns/promises `lookup(host, { all: true })` gives them. */
export type LookupAll = (hostname: string) => Promise<readonly { address: string }[]>;

/**
 * Not a public unicast address (RFC 6890 and the IANA special-purpose registry): this network 0/8, private 10/8,
 * carrier NAT 100.64/10, loopback 127/8, link-local 169.254/16, private 172.16/12, IETF protocol assignments
 * 192.0.0/24, private 192.168/16, benchmarking 198.18/15, and multicast plus reserved 224/3.
 */
function isPrivateIpv4(a: number, b: number, c: number): boolean {
    return (
        a === 0 ||
        a === 10 ||
        (a === 100 && b >= 64 && b <= 127) ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 0 && c === 0) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224
    );
}

/** The eight 16-bit groups of an IPv6 address, a dotted IPv4 tail included, or null when it is not one. */
function ipv6Groups(text: string): number[] | null {
    let address = text.toLowerCase();
    const cut = address.lastIndexOf(':');
    const dotted = IPV4.exec(address.slice(cut + 1));
    if (dotted !== null) {
        const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
        address = `${address.slice(0, cut + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const halves = address.split('::');
    if (halves.length > 2) return null;
    const parse = (part: string | undefined): number[] | null => {
        if (part === undefined || part === '') return [];
        const groups = part.split(':').map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN));
        return groups.some(Number.isNaN) ? null : groups;
    };
    const head = parse(halves[0]);
    const back = parse(halves[1]);
    if (head === null || back === null) return null;
    const known = head.length + back.length;
    if (halves.length === 1) return known === 8 ? head : null;
    if (known > 7) return null;
    return [...head, ...new Array<number>(8 - known).fill(0), ...back];
}

function isPrivateIpv6(groups: number[]): boolean {
    const zeroUpTo = (end: number): boolean => groups.slice(0, end).every((group) => group === 0);
    const embedded = (): boolean => isPrivateIpv4((groups[6] ?? 0) >> 8, (groups[6] ?? 0) & 0xff, (groups[7] ?? 0) >> 8);
    // Unspecified :: and loopback ::1.
    if (zeroUpTo(7) && ((groups[7] ?? 0) === 0 || groups[7] === 1)) return true;
    // IPv4-mapped ::ffff:0:0/96, IPv4-compatible ::/96 and NAT64 64:ff9b::/96 reach the IPv4 address inside them.
    if (zeroUpTo(5) && groups[5] === 0xffff) return embedded();
    if (zeroUpTo(6)) return embedded();
    if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) return embedded();
    const first = groups[0] ?? 0;
    // fc00::/7 unique local, fe80::/10 link-local, ff00::/8 multicast.
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

/** True for an address, as text, that is not a public unicast address. False for anything that is not an address. */
function isPrivateIp(address: string): boolean {
    const v4 = IPV4.exec(address);
    if (v4 !== null) return isPrivateIpv4(Number(v4[1]), Number(v4[2]), Number(v4[3]));
    const groups = ipv6Groups(address);
    return groups !== null && isPrivateIpv6(groups);
}

/** A host written as an address, not a name: IPv4 as the URL parser writes it, or IPv6 in brackets. */
const isLiteral = (hostname: string): boolean => IPV4.test(hostname) || hostname.startsWith('[');
const bare = (hostname: string): string => (hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname);

/**
 * True for a host that is plainly inside a private network: a literal address that is not public, or the name
 * localhost (RFC 6761 keeps localhost and *.localhost on this machine). Other names are judged by `whyNotReachable`.
 */
function isPrivateHost(hostname: string): boolean {
    const name = hostname.replace(/\.$/, '');
    return name === 'localhost' || name.endsWith('.localhost') || (isLiteral(hostname) && isPrivateIp(bare(hostname)));
}

const isLocalDevelopment = (target: URL): boolean => target.protocol === 'http:' && (target.hostname === 'localhost' || target.hostname === '127.0.0.1');

/** Why a call may not go to this address, or null when it may. Names are not looked up here: see `whyNotReachable`. */
export function whyNotAllowed(url: string, allowedHosts: string[]): string | null {
    let target: URL;
    try {
        target = new URL(url);
    } catch {
        return 'That is not an address.';
    }
    // The proof travels with the request. Outside this machine that is only done over https.
    if (target.protocol !== 'https:' && !isLocalDevelopment(target)) return 'A signed call goes over https.';
    if (target.username !== '' || target.password !== '') return 'An address with a user name or password in it is not called.';
    // An address someone hands the agent must not make it reach into the developer's own network (a router, a
    // database, a cloud metadata address). Plain http to this machine stays open for local development.
    if (!isLocalDevelopment(target) && isPrivateHost(target.hostname) && !allowedHosts.includes(target.hostname)) return INSIDE_A_PRIVATE_NETWORK;
    if (allowedHosts.length > 0 && !allowedHosts.includes(target.hostname)) return `This agent is not set up to call ${target.hostname}.`;
    return null;
}

let systemLookup: Promise<LookupAll | null> | undefined;

/** node:dns/promises, loaded on first use. Null on a runtime without it, where names are not looked up. */
function defaultLookup(): Promise<LookupAll | null> {
    systemLookup ??= import('node:dns/promises').then(
        (dns): LookupAll => (hostname) => dns.lookup(hostname, { all: true }),
        (): null => null
    );
    return systemLookup;
}

/**
 * Why a request may not go to this address, or null when it may: `whyNotAllowed`, and then the addresses its name
 * resolves to, so a public name that points inside a private network is refused too. A host in `allowedHosts` is
 * not looked up. The connection is not pinned to the address checked here (README, "What the address check does
 * not do").
 */
export async function whyNotReachable(url: string, allowedHosts: string[], lookup?: LookupAll | null): Promise<string | null> {
    const why = whyNotAllowed(url, allowedHosts);
    if (why !== null) return why;
    const target = new URL(url);
    if (isLocalDevelopment(target) || isLiteral(target.hostname) || allowedHosts.includes(target.hostname)) return null;
    const resolve = lookup === undefined ? await defaultLookup() : lookup;
    if (resolve === null) return null;
    let answers: readonly { address: string }[];
    try {
        answers = await resolve(target.hostname);
    } catch {
        return `Could not look up ${target.hostname}.`;
    }
    if (answers.length === 0) return `Could not look up ${target.hostname}.`;
    return answers.some((answer) => isPrivateIp(answer.address)) ? INSIDE_A_PRIVATE_NETWORK : null;
}
