// A local stand-in for a Playdeck, for trying the examples without a network or model keys:
//
//   node stub-playdeck.mjs          then use http://127.0.0.1:8765/alex as the Playdeck's address
//
// It serves a card that offers A2A 1.0 and 0.3, answers on three lanes, and writes the receipt extension. The
// token pd_peer_example_token_0001 opens the known-agent lane. It does NOT check signatures: a request that
// carries one is answered as "verified" without any Concordium lookup. A real Playdeck's gate does that check.
import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';

const PORT = Number(process.env.PORT ?? 8765);
const BASE = `http://127.0.0.1:${PORT}`;
const RECEIPT = 'https://www.playdeck.co/a2a/extensions/receipt/v1';
const GOOD_TOKEN = 'pd_peer_example_token_0001';
let prev = null;

const card = {
    name: 'Alex (local stub)',
    description: 'A local stand-in for a Playdeck.',
    supportedInterfaces: [
        { url: `${BASE}/alex/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
        { url: `${BASE}/alex/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '0.3' },
    ],
    url: `${BASE}/alex/a2a`,
    protocolVersion: '0.3.0',
    preferredTransport: 'JSONRPC',
    version: '1.0.0',
    capabilities: { streaming: false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [{ id: 'ask', name: 'Ask Alex', description: 'Questions about Alex', tags: ['ask'] }],
    securitySchemes: { peerToken: { type: 'http', scheme: 'bearer' } },
};

const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
};

createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
        const path = new URL(req.url, BASE).pathname;
        console.error(`${req.method} ${path} auth=${req.headers.authorization ? 'bearer' : '-'} sig=${req.headers['signature-input'] ? 'yes' : '-'} a2a=${req.headers['a2a-version'] ?? '-'}`);
        if (req.method === 'GET' && (path === '/alex/.well-known/agent-card.json' || path === '/.well-known/agent-card.json')) return send(res, 200, card);
        if (req.method !== 'POST' || path !== '/alex/a2a') return send(res, 404, { error: 'not_found' });
        const auth = req.headers.authorization ?? '';
        let lane = 'public';
        if (req.headers['signature-input']) lane = 'verified';
        else if (auth.startsWith('Bearer ')) {
            if (auth.slice(7) !== GOOD_TOKEN) return send(res, 401, { error: 'bad_peer_token' }, { 'WWW-Authenticate': `Bearer realm="${BASE}", error="invalid_token"` });
            lane = 'peer';
        }
        const rpc = JSON.parse(raw || '{}');
        const text = rpc.params?.message?.parts?.map((part) => part.text ?? '').join(' ') ?? '';
        const hash = createHash('sha256').update(`${prev}|${lane}|${text}`).digest('hex');
        const metadata = { [RECEIPT]: { trustLevel: lane, receiptHash: hash, prevHash: prev } };
        prev = hash;
        const answer = `Alex (stub) heard "${text.slice(0, 80)}" on the ${lane} lane.`;
        const contextId = rpc.params?.message?.contextId ?? randomUUID();
        if (rpc.method === 'SendMessage') {
            return send(res, 200, { jsonrpc: '2.0', id: rpc.id, result: { task: { id: randomUUID(), contextId, status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ artifactId: 'a', parts: [{ text: answer }] }], metadata } } });
        }
        if (rpc.method === 'message/send') {
            return send(res, 200, { jsonrpc: '2.0', id: rpc.id, result: { kind: 'message', messageId: randomUUID(), role: 'agent', contextId, parts: [{ kind: 'text', text: answer }], metadata } });
        }
        return send(res, 200, { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } });
    });
}).listen(PORT, '127.0.0.1', () => console.error(`stub Playdeck on ${BASE}/alex`));
