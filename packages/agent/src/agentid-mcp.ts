import type { McpServer } from '@modelcontextprotocol/server';
import type { LocalAccount } from 'viem/accounts';
import { z } from 'zod';

import { keyStatus, prepareBind, prepareRelease, previewOf, type LedgerCall, type LedgerOptions } from './agentid';

// The Agent ID tools of the adaptor. They build and read; none of them sends. Sending is the holder's wallet's
// job, after the holder saw the preview and said yes, so no tool here can be talked into moving anything.

export interface AgentIdToolOptions extends LedgerOptions {
    /** The agent's own key. It signs the bind request in this process and is never returned by a tool. */
    account?: LocalAccount;
}

const text = (value: unknown, isError = false) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) });
const reason = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

// Matches an Ethereum-style address: 0x followed by exactly 40 hex characters.
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

const NEXT =
    "Nothing was sent. Show the preview to the person as it is. Then have their wallet preview the same call, which also sends nothing (baw contract-call preview with exactly this from, to, value 0 and inputData), and show what the wallet answers. Wait for an explicit yes from the person before you execute by request id. If any value differs from this preview, or the wallet reports a risk, stop and say so.";

function prepared(call: LedgerCall) {
    return { preview: previewOf(call), call, wouldGoThrough: call.simulated.ok, next: NEXT };
}

export function registerAgentIdTools(server: McpServer, options: AgentIdToolOptions): void {
    const { account, ...ledger } = options;

    server.registerTool(
        'agent_id_status',
        {
            description:
                'Read from BNB Chain whether the holder of an Agent ID stands behind an agent key. With no key given, this agent\'s own key is read. This says nothing about Concordium.',
            inputSchema: z.object({ key: address.optional().describe("The key's address. Leave out to read this agent's own key.") }),
        },
        async ({ key }) => {
            const asked = key ?? account?.address;
            if (asked === undefined) return text({ error: 'no key is set for this agent, so name the key to read' }, true);
            try {
                return text(await keyStatus(asked, ledger));
            } catch (cause) {
                return text({ error: reason(cause) }, true);
            }
        }
    );

    server.registerTool(
        'agent_id_prepare_bind',
        {
            description:
                "Build the one call with which the holder of an Agent ID stands behind this agent's key, and a plain preview of it. This tool sends nothing and cannot send. The person must see the preview and say yes before their own wallet sends it.",
            inputSchema: z.object({ owner: address.describe('The address of the wallet that holds the Agent ID and will send the call') }),
        },
        async ({ owner }) => {
            if (account === undefined) return text({ error: 'no key is set for this agent. Make one with: linkgate agent-id keygen --out <file>' }, true);
            try {
                return text(prepared(await prepareBind({ ...ledger, account, owner })));
            } catch (cause) {
                return text({ error: reason(cause) }, true);
            }
        }
    );

    server.registerTool(
        'agent_id_prepare_release',
        {
            description:
                'Build the call that switches an agent key off on the ledger, and a plain preview of it. This tool sends nothing. After the call is sent by its owner, every gate turns the key away.',
            inputSchema: z.object({ owner: address.describe("The key's owner: the wallet that will send the call"), key: address.optional().describe("The key to switch off. Leave out for this agent's own key.") }),
        },
        async ({ owner, key }) => {
            const asked = key ?? account?.address;
            if (asked === undefined) return text({ error: 'no key is set for this agent, so name the key to switch off' }, true);
            try {
                return text(prepared(await prepareRelease(asked, owner, ledger)));
            } catch (cause) {
                return text({ error: reason(cause) }, true);
            }
        }
    );
}
