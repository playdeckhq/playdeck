// A stand-in for a paid agent service, for trying payments on this machine. It is not part of the product: it
// plays the seller, so that a persona has something to buy from.
//
// One route, GET /paid/summary, costs 0.02 test CCD. Two doors stand in front of it, in this order:
//
//   1. the gate      the caller must be an agent with an accountable owner on Concordium
//   2. the payment   x402, settled on Concordium testnet with the fee paid by a sponsor
//
// The order matters. A caller with nobody behind it is turned away before it is even told the price, so it is
// refused before any money moves.
//
//   pnpm --filter @playdeck/gateway paid-service
import { readFile } from 'node:fs/promises';

import { serve } from '@hono/node-server';
import { guard } from '@linkgate/gate/web';
import { Hono } from 'hono';

import { paid, sponsoredFacilitator } from '../src/pay';

const SECRETS = new URL('../../../infra/local/secrets/', import.meta.url);
const PORT = Number(process.env.PAID_SERVICE_PORT ?? 18031);
const PRICE_MICRO_CCD = 20_000n;

const seller = JSON.parse(await readFile(new URL('testnet-gate.export', SECRETS), 'utf8')) as { value: { address: string } };
const { client, sponsor } = await sponsoredFacilitator(new URL('testnet-sponsor.export', SECRETS).pathname);

const app = new Hono();
app.use('/paid/*', async (c, next) => {
    const outcome = await guard(c.req.raw.clone(), { network: 'testnet' });
    if (outcome instanceof Response) return outcome;
    // The gate can be set to stay open while the registry is down. A seller that takes money does not.
    if (outcome.agent === null) return c.json({ error: 'registry_unavailable' }, 503);
    await next();
});
app.use(paid([{ route: 'GET /paid/summary', payTo: seller.value.address, prices: [{ unit: 'CCD', amount: PRICE_MICRO_CCD }], description: 'A market summary' }], client));
app.get('/paid/summary', (c) => c.json({ summary: 'Sample text from the stand-in paid service.' }));

serve({ fetch: app.fetch, hostname: '127.0.0.1', port: PORT }, (address) => {
    console.log(`paid service on http://${address.address}:${address.port}/paid/summary, 0.02 test CCD, fees sponsored by ${sponsor}`);
});
