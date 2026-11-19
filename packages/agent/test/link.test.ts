import { createHash } from 'node:crypto';

import { ETH_ACCOUNT, OTHER_OWNER, OWNER } from '@linkgate/gate/testing';
import { describe, expect, it } from 'vitest';

import { canonicalMessage, ethereumAgentKey, link, LinkError, solanaAgentKey, switchOff, waitUntilHosted, type BuiltCall, type LinkInput } from '../src';

const CHAIN = 'eip155:84532';
const CARD_URL = 'https://bot.example/agent-card.json';
const sha256 = (text: string | Uint8Array): string => createHash('sha256').update(text).digest('hex');

/** The two registries and the service that builds calls for them, held in memory. `send` plays the owner's account. */
function chain(options: { boundTo?: string; agentOwner?: string; indexLag?: number } = {}) {
    const state = {
        binding: options.boundTo === undefined ? null : { owner: options.boundTo, status: 'Active' },
        agent:
            options.agentOwner === undefined
                ? null
                : ({ token_id: '1300', token_address: 'JyP9YLinkedAgentBadge1', owner_account: options.agentOwner, agent_uri: null, metadata_hash_hex: null } as Record<string, string | null>),
        // How many reads of the index still miss an agent that was just registered.
        lag: 0,
        tamper: false,
        wrongCardHash: false,
    };
    const asked: string[] = [];
    const sent: string[] = [];
    let pinned: { url: string; hash: string } | null = null;

    const call = (receive_name: string): BuiltCall => ({ contract_address: { index: 12801, subindex: 0 }, receive_name, parameter_hex: '00', suggested_energy: 30000 });
    const registry: LinkInput['registry'] = {
        async call(tool, args) {
            asked.push(tool);
            if (tool === 'owner_of_key') return state.binding;
            if (tool === 'build_cis8_canonical_bytes') {
                const bytes = canonicalMessage({
                    account: state.tamper ? OTHER_OWNER : String(args['concordium_account']),
                    contract: { index: 12801n, subindex: 0n },
                    genesisHash: '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796',
                    namespace: String(args['external_namespace']),
                    keyType: String(args['external_key_type']),
                    publicKeyHex: String(args['external_public_key_hex']),
                    proofScheme: String(args['proof_scheme']),
                });
                return { bytes_hex: Buffer.from(bytes).toString('hex') };
            }
            if (tool === 'build_cis8_register') return call('CIS-8.registerExternalKey');
            if (tool === 'agent_by_external_reference') {
                if (state.lag > 0) {
                    state.lag -= 1;
                    return null;
                }
                return state.agent;
            }
            if (tool === 'build_register') return call('CIS-8004.register');
            if (tool === 'build_agent_card') {
                const text = JSON.stringify({ name: args['name'], url: args['agent_uri'], token: args['token_id'], services: args['services'] ?? null });
                return { agent_card_json: text, metadata_hash_hex: state.wrongCardHash ? '0'.repeat(64) : sha256(text) };
            }
            if (tool === 'build_set_agent_uri') {
                pinned = { url: String(args['agent_uri']), hash: String(args['metadata_hash_hex']) };
                return call('CIS-8004.setAgentURI');
            }
            throw new Error(`the test registry has no tool ${tool}`);
        },
    };
    const owner: LinkInput['owner'] = {
        account: OWNER,
        async send(built) {
            sent.push(built.receive_name);
            if (built.receive_name === 'CIS-8.registerExternalKey') state.binding = { owner: OWNER, status: 'Active' };
            if (built.receive_name === 'CIS-8004.register') {
                state.agent = { token_id: '1300', token_address: 'JyP9YLinkedAgentBadge1', owner_account: OWNER, agent_uri: null, metadata_hash_hex: null };
                state.lag = options.indexLag ?? 0;
            }
            if (built.receive_name === 'CIS-8004.setAgentURI' && state.agent !== null && pinned !== null) {
                state.agent = { ...state.agent, agent_uri: pinned.url, metadata_hash_hex: pinned.hash };
            }
            return `tx-${sent.length}`;
        },
    };
    return { state, asked, sent, registry, owner };
}

function linking(world: ReturnType<typeof chain>, overrides: Partial<LinkInput> = {}) {
    const signed: Uint8Array[] = [];
    const saved: string[] = [];
    const hosted: string[] = [];
    const lines: string[] = [];
    const input: LinkInput = {
        agent: ethereumAgentKey({
            address: ETH_ACCOUNT.address,
            publicKey: ETH_ACCOUNT.publicKey,
            signMessage: async (args) => {
                signed.push(args.message.raw);
                return ETH_ACCOUNT.signMessage(args);
            },
        }),
        chain: CHAIN,
        owner: world.owner,
        registry: world.registry,
        card: { name: 'Research bot', description: 'Finds and summarises papers.', url: CARD_URL },
        saveCard: async (text) => void saved.push(text),
        waitUntilHosted: async (url, hash) => void hosted.push(`${url} ${hash}`),
        log: (line) => void lines.push(line),
        sleep: async () => {},
        ...overrides,
    };
    return { input, signed, saved, hosted, lines };
}

describe('linking an agent to an owner', () => {
    it('binds the key, registers the agent and pins the card, in that order', async () => {
        const world = chain();
        const run = linking(world);

        const linked = await link(run.input);

        expect(world.sent).toEqual(['CIS-8.registerExternalKey', 'CIS-8004.register', 'CIS-8004.setAgentURI']);
        expect(linked).toMatchObject({ owner: OWNER, tokenId: '1300', badge: 'JyP9YLinkedAgentBadge1', cardUrl: CARD_URL, cardHash: sha256(run.saved[0] ?? '') });
        expect(linked.transactions.map((entry) => entry.step)).toEqual(['bind_key', 'register', 'pin_card']);
        // The key signed one statement: the one that names this owner.
        expect(run.signed).toHaveLength(1);
        expect(world.state.agent).toMatchObject({ agent_uri: CARD_URL, metadata_hash_hex: linked.cardHash });
        // The card was up before its hash was pinned.
        expect(run.hosted).toEqual([`${CARD_URL} ${linked.cardHash}`]);
    });

    it('does nothing the second time', async () => {
        const world = chain();
        await link(linking(world).input);
        world.sent.length = 0;
        const again = linking(world);

        const linked = await link(again.input);

        expect(world.sent).toEqual([]);
        expect(again.signed).toEqual([]);
        expect(again.hosted).toEqual([]);
        expect(linked.transactions).toEqual([]);
        expect(linked.badge).toBe('JyP9YLinkedAgentBadge1');
    });

    it('carries on from where an earlier run stopped', async () => {
        const world = chain({ boundTo: OWNER });
        const run = linking(world);
        await link(run.input);
        expect(world.sent).toEqual(['CIS-8004.register', 'CIS-8004.setAgentURI']);
        expect(run.signed).toEqual([]);
    });

    it('never takes a key away from another owner', async () => {
        const world = chain({ boundTo: OTHER_OWNER });
        const run = linking(world);
        await expect(link(run.input)).rejects.toThrow(/already bound to another owner/);
        expect(run.signed).toEqual([]);
        expect(world.sent).toEqual([]);
    });

    it('signs nothing when the service would have the key sign a different statement', async () => {
        const world = chain();
        world.state.tamper = true;
        const run = linking(world);
        await expect(link(run.input)).rejects.toThrow(/Nothing was signed/);
        expect(run.signed).toEqual([]);
        expect(world.sent).toEqual([]);
    });

    it('waits for the registry to list a new agent', async () => {
        const world = chain({ indexLag: 3 });
        const linked = await link(linking(world).input);
        expect(linked.tokenId).toBe('1300');
        expect(world.sent).toHaveLength(3);
    });

    it('says so, and pins nothing, when the registry still does not list the agent', async () => {
        const world = chain({ indexLag: 99 });
        await expect(link(linking(world).input)).rejects.toThrow(/does not list it yet/);
        expect(world.sent).toEqual(['CIS-8.registerExternalKey', 'CIS-8004.register']);
    });

    it('stops when the agent for this key belongs to someone else', async () => {
        const world = chain({ boundTo: OWNER, agentOwner: OTHER_OWNER });
        await expect(link(linking(world).input)).rejects.toThrow(/belongs to another owner/);
        expect(world.sent).toEqual([]);
    });

    it('pins nothing when the card does not match its hash', async () => {
        const world = chain();
        world.state.wrongCardHash = true;
        const run = linking(world);
        await expect(link(run.input)).rejects.toThrow(/does not match the hash/);
        expect(world.sent).toEqual(['CIS-8.registerExternalKey', 'CIS-8004.register']);
        expect(run.saved).toEqual([]);
    });

    it('pins nothing until the card is being served', async () => {
        const world = chain();
        const run = linking(world, {
            waitUntilHosted: async () => {
                throw new LinkError('not served');
            },
        });
        await expect(link(run.input)).rejects.toThrow('not served');
        expect(world.sent).toEqual(['CIS-8.registerExternalKey', 'CIS-8004.register']);
        // The card was still written out, so the owner has the bytes to put up.
        expect(run.saved).toHaveLength(1);
    });

    it('puts the address other agents call into the card, when there is one', async () => {
        const world = chain();
        const run = linking(world, { card: { name: 'Research bot', description: 'Finds papers.', url: CARD_URL, serviceUrl: 'https://bot.example/a2a' } });
        await link(run.input);
        expect(JSON.parse(run.saved[0] ?? '{}')).toMatchObject({ services: { a2a: 'https://bot.example/a2a' } });
    });

    it('takes only a public https address for the card', async () => {
        const world = chain();
        const run = linking(world, { card: { name: 'Research bot', description: 'Finds papers.', url: 'http://localhost:3000/card.json' } });
        await expect(link(run.input)).rejects.toThrow(/https/);
        expect(world.asked).toEqual([]);
    });
});

describe('linking a Solana key', () => {
    const SEED = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const SOLANA = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';

    it('registers the key as ed25519 and proves it with a signature over the statement itself', async () => {
        const world = chain();
        const proofs: unknown[] = [];
        const registry: LinkInput['registry'] = {
            call: async (tool, args) => {
                if (tool === 'build_cis8_register') proofs.push({ key: args['external_key'], proof: args['proof'] });
                return world.registry.call(tool, args);
            },
        };
        const key = solanaAgentKey(SEED);
        const run = linking(world, { agent: key, chain: SOLANA, registry });

        const linked = await link(run.input);

        expect(linked.transactions.map((entry) => entry.step)).toEqual(['bind_key', 'register', 'pin_card']);
        const [sent] = proofs as { key: { namespace: string; key_type: string; public_key_hex: string }; proof: { scheme: string; signature_hex: string } }[];
        expect(sent?.key).toEqual({ namespace: SOLANA, key_type: 'ed25519', public_key_hex: key.publicKeyHex });
        expect(sent?.proof.scheme).toBe('solana-ed25519');
        // 64 bytes: an ed25519 signature, with nothing wrapped around the statement first.
        expect(sent?.proof.signature_hex).toMatch(/^[0-9a-f]{128}$/);
    });

    it('takes the seed or the keypair file form, and nothing else', () => {
        const pair = new Uint8Array(64);
        pair.set(SEED);
        expect(solanaAgentKey(pair).address).toBe(solanaAgentKey(SEED).address);
        expect(solanaAgentKey(SEED).publicKeyHex).toHaveLength(64);
        expect(() => solanaAgentKey(new Uint8Array(33))).toThrow(LinkError);
    });
});

describe('the off switch', () => {
    /** A registry with one agent in it, and an owner whose signature revokes it. */
    function registryWith(agent: Record<string, string>) {
        const sent: string[] = [];
        const asked: string[] = [];
        const registry: LinkInput['registry'] = {
            call: async (tool, args) => {
                asked.push(tool);
                if (tool === 'agent_of') return args['token_id'] === agent['token_id'] ? agent : null;
                if (tool === 'agent_by_token_address') return args['token_address'] === agent['token_address'] ? agent : null;
                if (tool === 'build_revoke') return { contract_address: { index: 12802, subindex: 0 }, receive_name: 'CIS-8004.revoke', parameter_hex: '00', suggested_energy: 30000 };
                throw new Error(`the test registry has no tool ${tool}`);
            },
        };
        const owner: LinkInput['owner'] = {
            account: OWNER,
            send: async (built) => {
                sent.push(built.receive_name);
                agent['status'] = 'Revoked';
                return 'tx-off';
            },
        };
        return { registry, owner, sent, asked };
    }
    const active = () => ({ token_id: '1300', token_address: 'JyP9YLinkedAgentBadge1', owner_account: OWNER, status: 'Active' });

    it('revokes the agent, found by its number or by its badge', async () => {
        const byNumber = registryWith(active());
        expect(await switchOff({ reference: ' 1300 ', owner: byNumber.owner, registry: byNumber.registry })).toEqual({ tokenId: '1300', transaction: 'tx-off' });
        expect(byNumber.sent).toEqual(['CIS-8004.revoke']);

        const byBadge = registryWith(active());
        expect((await switchOff({ reference: 'JyP9YLinkedAgentBadge1', owner: byBadge.owner, registry: byBadge.registry })).transaction).toBe('tx-off');
        expect(byBadge.asked[0]).toBe('agent_by_token_address');
    });

    it('sends nothing for an agent that is already off', async () => {
        const world = registryWith({ ...active(), status: 'Revoked' });
        expect(await switchOff({ reference: '1300', owner: world.owner, registry: world.registry })).toEqual({ tokenId: '1300', transaction: null });
        expect(world.sent).toEqual([]);
    });

    it('never switches off an agent that belongs to someone else, or one that is not there', async () => {
        const theirs = registryWith({ ...active(), owner_account: OTHER_OWNER });
        await expect(switchOff({ reference: '1300', owner: theirs.owner, registry: theirs.registry })).rejects.toThrow(/belongs to another owner/);
        expect(theirs.sent).toEqual([]);
        const nobody = registryWith(active());
        await expect(switchOff({ reference: '999', owner: nobody.owner, registry: nobody.registry })).rejects.toThrow(/no agent with that number or badge/);
    });
});

describe('waiting for a card to be served', () => {
    const CARD = '{"name":"Research bot"}';

    function clock() {
        let now = 0;
        return { now: () => now, sleep: async (ms: number) => void (now += ms) };
    }

    it('returns once the address serves exactly the card', async () => {
        const answers = [new Response('not found', { status: 404 }), new Response('{"name":"an older card"}'), new Response(CARD)];
        let asked = 0;
        const time = clock();
        await waitUntilHosted(CARD_URL, sha256(CARD), { fetch: async () => answers[asked++] ?? new Response(CARD), ...time });
        expect(asked).toBe(3);
    });

    it('gives up after ten minutes and says what the address served', async () => {
        const time = clock();
        const waiting = waitUntilHosted(CARD_URL, sha256(CARD), { fetch: async () => new Response('something else'), ...time });
        await expect(waiting).rejects.toThrow(/within ten minutes \(it serves something else\)/);
        expect(time.now()).toBeGreaterThan(9 * 60 * 1000);
    });

    it('keeps asking through an address that cannot be reached', async () => {
        let asked = 0;
        const time = clock();
        await waitUntilHosted(CARD_URL, sha256(CARD), {
            fetch: async () => {
                asked += 1;
                if (asked < 3) throw new Error('connection refused');
                return new Response(CARD);
            },
            ...time,
        });
        expect(asked).toBe(3);
    });
});
