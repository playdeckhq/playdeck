import path from 'node:path';

import type { NextConfig } from 'next';

const config: NextConfig = {
    // A plain static site: the checker asks Concordium's registry service straight from the browser, so there is
    // no server of ours between a visitor and the chain data, and the site can be hosted anywhere.
    output: 'export',
    // The core package ships TypeScript source, so Next has to compile it.
    transpilePackages: ['@linkgate/core'],
    outputFileTracingRoot: path.join(__dirname, '../..'),
    poweredByHeader: false,
};

export default config;
