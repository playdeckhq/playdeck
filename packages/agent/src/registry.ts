// Concordium's hosted registry service, asked to build contract calls and to read the registries. It holds no
// keys: what it builds is signed elsewhere. Unlike the reader in @linkgate/core this keeps no cache, because
// linking changes the very records it reads between one call and the next.

const SERVICE = 'https://agent-registry-mcp.concordium.com/mcp';
const TIMEOUT_MS = 30_000;

/** A contract call as the service builds it, ready for the owner's account to sign. */
export interface BuiltCall {
    contract_address: { index: number; subindex: number };
    receive_name: string;
    parameter_hex: string;
    suggested_energy: number;
}

export interface RegistryService {
    /** Calls one tool of the service and returns its JSON result. Throws when the service refuses or fails. */
    call(tool: string, args: Record<string, unknown>): Promise<unknown>;
}

export function registryService(options: { network?: 'testnet'; fetch?: typeof fetch; url?: string } = {}): RegistryService {
    const send = options.fetch ?? fetch;
    const network = options.network ?? 'testnet';
    return {
        async call(tool, args) {
            const response = await send(options.url ?? SERVICE, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: { network, ...args } } }),
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });
            if (!response.ok) throw new Error(`the registry service answered ${response.status} for ${tool}`);
            const raw = await response.text();
            // The service may wrap its reply as a server-sent event: the JSON then follows "data:".
            const line = raw.split('\n').find((entry) => entry.startsWith('data:'));
            const envelope = JSON.parse(line === undefined ? raw : line.slice('data:'.length)) as {
                error?: { message?: string };
                result?: { isError?: boolean; content?: { text?: unknown }[] };
            };
            if (envelope.error !== undefined) throw new Error(`${tool} failed: ${envelope.error.message ?? 'no reason given'}`);
            const text = envelope.result?.content?.[0]?.text;
            if (typeof text !== 'string') throw new Error(`${tool} returned no content`);
            if (envelope.result?.isError === true) throw new Error(`${tool} failed: ${text.slice(0, 300)}`);
            return JSON.parse(text) as unknown;
        },
    };
}

/** Reads one field of a JSON object the service returned, as a string. Undefined when it is absent or not text. */
export function field(value: unknown, name: string): string | undefined {
    if (typeof value !== 'object' || value === null || !(name in value)) return undefined;
    const found = (value as Record<string, unknown>)[name];
    if (typeof found === 'string') return found;
    return typeof found === 'number' ? String(found) : undefined;
}

/** Narrows what a builder tool returned to a call that can be sent, or throws. */
export function builtCall(value: unknown, tool: string): BuiltCall {
    const call = value as Partial<BuiltCall> | null;
    const address = call?.contract_address;
    if (
        typeof call !== 'object' ||
        call === null ||
        typeof address?.index !== 'number' ||
        typeof address.subindex !== 'number' ||
        typeof call.receive_name !== 'string' ||
        typeof call.parameter_hex !== 'string' ||
        typeof call.suggested_energy !== 'number'
    ) {
        throw new Error(`${tool} did not return a contract call`);
    }
    return { contract_address: address, receive_name: call.receive_name, parameter_hex: call.parameter_hex, suggested_energy: call.suggested_energy };
}
