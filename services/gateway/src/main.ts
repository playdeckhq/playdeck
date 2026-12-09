import { ConcordiumGRPCWebClient } from '@concordium/web-sdk';
import { serve } from '@hono/node-server';

import { agentIdLaneFromSettings } from './agentid';
import { anchorHead } from './anchor';
import { createGateway } from './app';
import { ConcordiumAnchors, NODE_PORT, NODE_URL } from './concordium';
import { personaDoors } from './door';
import { escrowAddressFrom, escrowNodeOf } from './escrow';
import { ownerFactsFinder } from './ownerfacts';
import { OwnerProofs, ownerProofHandlers } from './ownerproof';
import { apiSpendPolicy, sponsoredFacilitator } from './pay';
import { FileReceipts } from './receipts';
import { anchorsFile, optionalSetting, receiptsFile, setting, wholeNumber } from './settings';
import { Sponsor, nodeOf, sponsoredCalls } from './sponsor';
import { openLogStore } from './store';
import { ConcordiumAccounts } from './wallet';

// Only GATEWAY_KEY is required. Everything else has a default that suits a single machine.

// Comma-separated when the gateway answers under more than one name.
const publicOrigins = optionalSetting('GATEWAY_PUBLIC_ORIGIN')
    ?.split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '');
const host = setting('GATEWAY_HOST', '127.0.0.1');
const port = wholeNumber('GATEWAY_PORT', 8010);

// Where the record is kept. Files, unless a database is named: a container on a managed platform keeps no disk
// between runs, and the record has to outlive the machine that wrote it.
openLogStore();

// One log for both kinds of line, so each new line names the one before it whichever kind that was.
const log = await FileReceipts.open(receiptsFile());

// With an account to carry the network fee, a persona whose owner has set a price is paid before a call is
// passed on. The payment goes from the caller to the owner. The account here pays only the fee.
const sponsorExport = optionalSetting('GATEWAY_SPONSOR_EXPORT');
const upstream = setting('GATEWAY_UPSTREAM', 'http://127.0.0.1:8000');
const gateKey = setting('GATEWAY_KEY');
// The sponsor pays fees only for transfers the payer's owner budgeted; the API answers from its budgets.
const payments =
    sponsorExport === undefined ? undefined : await sponsoredFacilitator(sponsorExport, apiSpendPolicy(upstream, gateKey));
// Playdeck Market's escrow instance, "<index>,<subindex>". Unset: no escrow calls are sponsored and nothing is read.
const escrow = escrowAddressFrom(optionalSetting('ESCROW_CONTRACT'));
const node = new ConcordiumGRPCWebClient(NODE_URL, NODE_PORT);
// The same account also pays the fee of an owner's own registry calls (sponsor.ts), so an owner can hold 0 CCD, and
// of a buyer's escrow calls once the escrow is set.
const sponsor = sponsorExport === undefined ? undefined : await Sponsor.fromExport(sponsorExport, nodeOf(node), sponsoredCalls(escrow));
// The account that anchors receipts also anchors an owner's proof of a fact: the request before the wallet
// answers it and the checked record after (ownerproof.ts).
const anchorExport = optionalSetting('GATEWAY_ANCHOR_EXPORT');
const anchorChain = anchorExport === undefined ? undefined : await ConcordiumAnchors.fromExport(anchorExport);
const ownerProofs = anchorChain === undefined ? undefined : ownerProofHandlers(new OwnerProofs({ chain: anchorChain }));

const ownerProofDocsUrl = optionalSetting('GATEWAY_OWNER_PROOF_DOCS_URL');
const verifiedOwnerDocsUrl = optionalSetting('GATEWAY_VERIFIED_OWNER_DOCS_URL');
// Off until a ledger address is set (GATEWAY_AGENT_ID_LEDGER): the lane reads BNB Chain, never Concordium.
const agentId = agentIdLaneFromSettings();
// Requests per address per minute from callers who bring nothing: the public lane, and the public anchor check.
const publicPerMinute = wholeNumber('GATEWAY_PUBLIC_REQUESTS_PER_MINUTE', 10);
const app = createGateway({
    upstream,
    gateKey,
    ...(publicOrigins === undefined ? {} : { publicOrigins }),
    ...(payments === undefined ? {} : { payments: { facilitator: payments.client } }),
    ...(sponsor === undefined ? {} : { sponsor }),
    ...(ownerProofs === undefined ? {} : { ownerProofs }),
    // Reading the escrow needs no account, so the API can confirm escrow transactions whether or not fees are sponsored.
    ...(escrow === undefined ? {} : { escrow: { contract: escrow, node: escrowNodeOf(node) } }),
    // Reading anchors back needs no account, so receipts can be checked whether or not this gateway anchors.
    receipts: { file: receiptsFile(), anchorsFile: anchorsFile(), log, chain: ConcordiumAnchors.reader(), publicChecksPerMinute: publicPerMinute },
    // Reading an account's keys needs no account either, so a wallet signature can always be checked.
    accounts: new ConcordiumAccounts(),
    // A standard A2A client has no badge. It can still reach a persona: with a token the owner issued it, or with
    // nothing, as a public caller who is only ever answered from what the owner made public. GATEWAY_OPEN_LANES=off
    // closes both doors again, leaving only the badge.
    ...(optionalSetting('GATEWAY_OPEN_LANES') === 'off'
        ? {}
        : { open: { peers: true, publicPerMinute, ...(agentId === undefined ? {} : { agentId }) } }),
    gate: {
        network: 'testnet',
        // Counted per owner account, not per key: making a thousand new keys does not help a spammer.
        limitPerOwner: { requests: wholeNumber('GATEWAY_REQUESTS_PER_MINUTE', 60), perSeconds: 60 },
        linkUrl: setting('GATEWAY_LINK_URL', 'https://www.playdeck.co/#concordium'),
        // Named only once a public page explains the step; until then a refusal says it in words alone.
        ...(ownerProofDocsUrl === undefined ? {} : { ownerProofDocsUrl }),
        // Named only once a public page explains how an agent gets a verified owner; until then refusals say it in words.
        ...(verifiedOwnerDocsUrl === undefined ? {} : { docsUrl: verifiedOwnerDocsUrl }),
        receipts: log,
        // What a caller must have to reach a persona is its owner's rule, read from the API; a caller's proof of an
        // owner fact is found and re-checked against a Concordium node (door.ts, ownerfacts.ts).
        door: personaDoors({ upstream, gateKey }),
        ownerFacts: ownerFactsFinder(),
    },
});

serve({ fetch: app.fetch, hostname: host, port }, (address) => {
    console.log(`gateway listening on http://${address.address}:${address.port}`);
    if (payments !== undefined) console.log(`asking each persona's price in CCD on Concordium testnet, fees carried by ${payments.sponsor}`);
    if (escrow !== undefined) console.log(`Playdeck Market escrow at <${escrow.index},${escrow.subindex}>`);
});

// With an account to pay the fee, the newest receipt is anchored on Concordium at a fixed pace. An anchor that
// fails is tried again at the next turn: the receipts are safe in the file meanwhile, only their anchor is late.
if (anchorChain !== undefined) {
    const chain = anchorChain;
    const everyMinutes = wholeNumber('GATEWAY_ANCHOR_EVERY_MINUTES', 60);
    const anchorNow = (): void => {
        anchorHead({ receiptsFile: receiptsFile(), anchorsFile: anchorsFile(), chain })
            .then((anchor) => {
                if (anchor !== null) console.log(`anchored ${anchor.count} receipts in transaction ${anchor.transaction}`);
            })
            .catch((cause: unknown) => {
                console.error(`anchoring failed, will try again in ${everyMinutes} minutes:`, cause instanceof Error ? cause.message : cause);
            });
    };
    // Once at start as well as on the timer: a hosted gateway sleeps between requests and may never stay up a
    // whole hour, so whatever was recorded before it slept is anchored as soon as it wakes.
    setTimeout(anchorNow, 15_000);
    setInterval(anchorNow, everyMinutes * 60_000);
    console.log(`anchoring receipts on Concordium testnet at start and every ${everyMinutes} minutes`);
}
