// Anchors the gateway's receipt file on Concordium testnet, once, and says what it did.
//
//   pnpm --filter @playdeck/gateway anchor
//
// Reads GATEWAY_RECEIPTS, GATEWAY_ANCHORS and GATEWAY_ANCHOR_EXPORT from the environment or from .env.
import { anchorHead } from './anchor';
import { ConcordiumAnchors } from './concordium';
import { anchorsFile, receiptsFile, setting } from './settings';
import { openLogStore } from './store';

openLogStore();

const anchor = await anchorHead({
    receiptsFile: receiptsFile(),
    anchorsFile: anchorsFile(),
    chain: await ConcordiumAnchors.fromExport(setting('GATEWAY_ANCHOR_EXPORT')),
});
console.log(
    anchor === null
        ? 'nothing new to anchor'
        : `anchored ${anchor.count} receipts, newest ${anchor.head.slice(0, 16)}…, in transaction ${anchor.transaction}`
);
