import { serve } from '@hono/node-server';

import { anchorHead } from './anchor';
import { createGateway } from './app';
import { ConcordiumAnchors } from './concordium';
import { sponsoredFacilitator } from './pay';
import { FileReceipts } from './receipts';
import { anchorsFile, optionalSetting, receiptsFile, setting, wholeNumber } from './settings';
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
const payments = sponsorExport === undefined ? undefined : await sponsoredFacilitator(sponsorExport);

const app = createGateway({
    upstream: setting('GATEWAY_UPSTREAM', 'http://127.0.0.1:8000'),
    gateKey: setting('GATEWAY_KEY'),
    ...(publicOrigins === undefined ? {} : { publicOrigins }),
    ...(payments === undefined ? {} : { payments: { facilitator: payments.client } }),
    // Reading anchors back needs no account, so receipts can be checked whether or not this gateway anchors.
    receipts: { file: receiptsFile(), anchorsFile: anchorsFile(), log, chain: ConcordiumAnchors.reader() },
    // Reading an account's keys needs no account either, so a wallet signature can always be checked.
    accounts: new ConcordiumAccounts(),
    gate: {
        network: 'testnet',
        // Counted per owner account, not per key: making a thousand new keys does not help a spammer.
        limitPerOwner: { requests: wholeNumber('GATEWAY_REQUESTS_PER_MINUTE', 60), perSeconds: 60 },
        linkUrl: setting('GATEWAY_LINK_URL', 'https://www.playdeck.co/#concordium'),
        receipts: log,
    },
});

serve({ fetch: app.fetch, hostname: host, port }, (address) => {
    console.log(`gateway listening on http://${address.address}:${address.port}`);
    if (payments !== undefined) console.log(`asking each persona's price in CCD on Concordium testnet, fees carried by ${payments.sponsor}`);
});

// With an account to pay the fee, the newest receipt is anchored on Concordium at a fixed pace. An anchor that
// fails is tried again at the next turn: the receipts are safe in the file meanwhile, only their anchor is late.
const anchorExport = optionalSetting('GATEWAY_ANCHOR_EXPORT');
if (anchorExport !== undefined) {
    const chain = await ConcordiumAnchors.fromExport(anchorExport);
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
