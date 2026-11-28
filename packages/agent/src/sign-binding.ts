import { canonicalMessage } from './canonical';
import type { AgentKey } from './link';

// Signing only: the agent's key signs the statement that binds it to an owner's Concordium account, and nothing is
// sent. The owner then sends the binding from their own wallet, in Playdeck's "Bring your agent" page, so the agent's
// key never leaves the machine it lives on and the owner needs no wallet export on that machine.

/** The Key Registry (CIS-8) on testnet and testnet's genesis hash: the statement names both, as `link` does. */
const KEY_REGISTRY = { index: 12801n, subindex: 0n };
const GENESIS_HASH = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';

/** What the page reads back: the key, the label it is bound under, and its signature of the statement. */
export interface SignedBinding {
    v: 1;
    owner: string;
    chain: string;
    address: string;
    key_type: AgentKey['keyType'];
    public_key_hex: string;
    proof_scheme: AgentKey['proofScheme'];
    signature_hex: string;
}

/** Signs the statement binding `agent` under `chain` to `owner` on Concordium testnet. Sends nothing. */
export async function signBinding(agent: AgentKey, chain: string, owner: string): Promise<SignedBinding> {
    const statement = canonicalMessage({
        account: owner,
        contract: KEY_REGISTRY,
        genesisHash: GENESIS_HASH,
        namespace: chain,
        keyType: agent.keyType,
        publicKeyHex: agent.publicKeyHex,
        proofScheme: agent.proofScheme,
    });
    return {
        v: 1,
        owner,
        chain,
        address: agent.address,
        key_type: agent.keyType,
        public_key_hex: agent.publicKeyHex,
        proof_scheme: agent.proofScheme,
        signature_hex: await agent.signStatement(statement),
    };
}

/** One line of JSON, so it can be copied from a terminal and pasted back into the page whole. */
export function bindingLine(binding: SignedBinding): string {
    return JSON.stringify(binding);
}
