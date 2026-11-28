// A public test identity from Concordium's own SDK tests (concordium-node-sdk-js, packages/sdk/test/ci/wasm/constants.ts,
// Apache-2.0). The seed is published there, so nothing here is a secret and nothing here must ever hold funds.
// It lets a test, or a testnet spike, play the wallet's part: make a real zero-knowledge presentation.

export const TEST_SEED =
    '8c5df632e3c80e45b14600bd89a501a8298356ee63375e7548a61be83e0f38e1f037084203cb432ab1ded89326328f9fb741b67084dabad582a0e37c086f8c1e';

/** Identity 0 of identity provider 0 for that seed, and its first credential. */
export const TEST_IDENTITY = { provider: 0, identity: 0, credential: 0 } as const;

/** The attributes of that identity which the owner-proof statements are about. Its other attributes are not needed. */
export const TEST_ATTRIBUTES: Record<string, string> = {
    countryOfResidence: 'DK',
    dob: '19700101',
    nationality: 'DK',
};
