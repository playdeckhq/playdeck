// One whole owner-proof round on Concordium testnet, with no wallet and no verifier service: the gate's own code
// asks and anchors, and the wallet's part is played by the public test identity of Concordium's SDK tests.
//
//   tsx --env-file-if-exists=.env demo/owner-proof.ts [badge] [file to write the record to]
//
// That identity owns no badge, so the gate's "holds the badge" check is switched off for the round and then run
// for real at the end, where it must be the one line that fails. A proof from a real owner's wallet needs no such
// switch. Signs the two anchors with GATEWAY_ANCHOR_EXPORT.
import { writeFile } from 'node:fs/promises';

import {
    AttributesKeys,
    ConcordiumGRPCWebClient,
    ConcordiumHdWallet,
    CredentialRegistrationId,
    VerifiablePresentationV1,
    VerificationRequestV1,
} from '@concordium/web-sdk';

import { holdsBadgeOnChain, verifyOwnerProof } from '../../../packages/agent/src/ownerproof';
import { ConcordiumAnchors, NODE_PORT, NODE_URL } from '../src/concordium';
import { OwnerProofs } from '../src/ownerproof';
import { setting } from '../src/settings';
import { openLogStore } from '../src/store';
import { TEST_ATTRIBUTES, TEST_IDENTITY, TEST_SEED } from '../test/fixtures/sdk-test-identity';

const [badge = 'JyP9YKdMU6vqcwZE7jxPm', out] = process.argv.slice(2);
const OWNER_OF_THE_BADGE = '3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s';

openLogStore();
const grpc = new ConcordiumGRPCWebClient(NODE_URL, NODE_PORT);
const proofs = new OwnerProofs({
    chain: await ConcordiumAnchors.fromExport(setting('GATEWAY_ANCHOR_EXPORT')),
    grpc,
    verify: (record, node, options) => verifyOwnerProof(record, node, { ...options, holdsBadge: async () => true }),
});

const started = await proofs.start({ badge, facts: ['adult', 'eu-nationality'] });
console.log('request anchored in', started.request.transactionRef);

const { provider, identity, credential } = TEST_IDENTITY;
const wallet = ConcordiumHdWallet.fromHex(TEST_SEED, 'Testnet');
const credId = CredentialRegistrationId.fromHexString(wallet.getCredentialId(provider, identity, credential, await grpc.getCryptographicParameters()).toString('hex'));
const account = (await grpc.getAccountInfo(credId)).accountAddress.address;
const request = VerificationRequestV1.fromJSON(started.request);
const statements = request.subjectClaims.flatMap((claim) => claim.statements);
const randomness: Record<string, string> = {};
for (const statement of statements) {
    randomness[statement.attributeTag] = wallet.getAttributeCommitmentRandomness(provider, identity, credential, AttributesKeys[statement.attributeTag]).toString('hex');
}
const presentation = await VerifiablePresentationV1.createFromAnchor(
    grpc,
    request,
    [VerifiablePresentationV1.createAccountClaims('Testnet', credId, provider, VerifiablePresentationV1.noRevealRequestedStatements(statements))],
    [{ type: 'account', issuer: provider, values: TEST_ATTRIBUTES, randomness }],
    []
);

const { record, check } = await proofs.finish({ request: started.request, presentation: JSON.parse(JSON.stringify(presentation)) as unknown, account });
console.log('record anchored in', record.anchors.record, '| proves', record.proves.join(', '), '| proved on', check.provedOn);
console.log('holds the birth date:', JSON.stringify(record).includes(TEST_ATTRIBUTES.dob ?? ''));

const real = await verifyOwnerProof(JSON.parse(JSON.stringify(record)), `${NODE_URL}:${NODE_PORT}`);
for (const line of real.lines) console.log(line.ok ? 'yes' : 'NO ', line.id, line.detail ?? '');
console.log('the badge owner holds the badge on chain:', await holdsBadgeOnChain(grpc)(badge, OWNER_OF_THE_BADGE));

const tampered = { ...record, proves: ['adult', 'eu-nationality', 'eu-residence'] };
console.log('a record that claims one fact too many:', (await verifyOwnerProof(tampered, grpc, { holdsBadge: async () => true })).lines.filter((line) => !line.ok).map((line) => line.id).join(', '));
if (out !== undefined) await writeFile(out, `${JSON.stringify(record, null, 1)}\n`);
