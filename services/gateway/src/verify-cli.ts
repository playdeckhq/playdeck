// Checks the gateway's receipt file: that every line follows from the one before it, and that every anchor is
// both in the file and on Concordium testnet. Needs no key and changes nothing. Exits 1 when anything is off.
//
//   pnpm --filter @playdeck/gateway verify
import { checkAnchors, readAnchors, readReceipts, type AnchorCheck } from './anchor';
import { ConcordiumAnchors } from './concordium';
import { chainHolds } from './receipts';
import { anchorsFile, receiptsFile } from './settings';
import { openLogStore } from './store';

openLogStore();

function verdictOf(check: AnchorCheck): string {
    if (check.inFile && check.onChain) return 'matches';
    const problems: string[] = [];
    if (!check.inFile) problems.push('the file no longer holds that receipt at that place');
    if (!check.onChain) problems.push('the transaction does not carry it');
    return `DOES NOT MATCH: ${problems.join(', ')}`;
}

const receipts = await readReceipts(receiptsFile());
const anchors = await readAnchors(anchorsFile());
const holds = chainHolds(receipts);
console.log(`${receipts.length} receipts, each following from the one before: ${holds ? 'yes' : 'NO'}`);

const checks = await checkAnchors(receipts, anchors, ConcordiumAnchors.reader());
for (const check of checks) {
    const { anchor } = check;
    console.log(`anchor of ${anchor.at}: ${anchor.count} receipts, transaction ${anchor.transaction}: ${verdictOf(check)}`);
}
if (anchors.length === 0) console.log('no anchors yet');

const sound = holds && checks.every((check) => check.inFile && check.onChain);
if (!sound) process.exitCode = 1;
