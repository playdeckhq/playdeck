// Run with: npx tsx --test lib/product.test.ts (the site has no test runner of its own).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AGENT_REGISTRY_ON_EXPLORER, ESCROW_ON_EXPLORER, KEY_REGISTRY_ON_EXPLORER, OWNER_ON_EXPLORER, explorerAccount, explorerContract, explorerRegisteredData, explorerTransaction } from './product';

const ANCHOR = '49c28a4aa84bc0e0d6f1384cb699db21050c3aeafd1e069ebb2d54eb788939a6';

test('the four kinds of link go to the same explorer as the app', () => {
    assert.equal(explorerAccount('3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s'), 'https://ccdexplorer.io/testnet/account/3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s');
    assert.equal(explorerTransaction(ANCHOR), `https://ccdexplorer.io/testnet/transaction/${ANCHOR}`);
    assert.equal(explorerContract(12802), 'https://ccdexplorer.io/testnet/instance/12802/0');
    assert.equal(explorerRegisteredData(ANCHOR), `https://ccdexplorer.io/testnet/transaction/${ANCHOR}`);
    assert.equal(OWNER_ON_EXPLORER, explorerAccount('3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s'));
    assert.equal(AGENT_REGISTRY_ON_EXPLORER, 'https://ccdexplorer.io/testnet/instance/12802/0');
    assert.equal(KEY_REGISTRY_ON_EXPLORER, 'https://ccdexplorer.io/testnet/instance/12801/0');
    assert.equal(ESCROW_ON_EXPLORER, 'https://ccdexplorer.io/testnet/instance/13342/0');
});
