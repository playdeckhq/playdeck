// What each of Playdeck's own A2A extensions means, as the code runs on the date below. A Playdeck's Agent Card names
// each URI; these pages are what a reader of the card finds there. When the code changes, the page changes with it.

/** One field of an extension's data, or one key of a signed block. */
export interface ExtensionField {
    name: string;
    type: string;
    meaning: string;
}

export interface Extension {
    /** The folder under /a2a/extensions/, and the word in the URI. */
    slug: 'receipt' | 'disclosure' | 'x-playdeck-auth';
    title: [string, string];
    metaTitle: string;
    description: string;
    lede: string;
    /** Where the data travels, in one paragraph. */
    carried: string;
    rely: string[];
    fieldsIntro: string;
    fields: ExtensionField[];
    exampleIntro: string;
    example: string;
    notPromised: string[];
    /** Parts the card's description states that no code acts on yet. Empty when every part runs. */
    notActedOn: string[];
}

export const EXTENSION_VERSION = 1;
export const WRITTEN_ON = '22 November 2026';
export const EXTENSIONS_ORIGIN = 'https://www.playdeck.co';

export function extensionPath(slug: Extension['slug']): string {
    return `/a2a/extensions/${slug}/v${EXTENSION_VERSION}`;
}

export function extensionUri(slug: Extension['slug']): string {
    return `${EXTENSIONS_ORIGIN}${extensionPath(slug)}`;
}

// The demo Playdeck's public values, as its card at the gate gives them. Hashes, nonces and signatures in the
// examples are made up.
const DEMO_ID = 'd5db3742-7e69-46fb-8b6d-411e4d477efe';
const DEMO_ENTITY_ID = 'zns:3f7a7745adf874bacf0e7e27e217ae94';
const DEMO_PUBLIC_KEY = 'ed25519:ceNumLQyo3z0n7SSeVhSb1vwjGMNugiD6rtuu99hHpw=';

const RECEIPT: Extension = {
    slug: 'receipt',
    title: ['The receipt extension,', 'version 1.'],
    metaTitle: 'The receipt extension for A2A, version 1',
    description:
        'What a Playdeck’s answer carries under the receipt extension: the hash of the receipt it wrote for the exchange on its owner’s chain, the one before it, where to check it, and the lane you were answered on.',
    lede: 'Each exchange with a Playdeck leaves a receipt on its owner’s chain of receipts. This extension hands you that receipt’s hash, and takes yours, so each side’s record names the other’s.',
    carried:
        'The data sits in the message’s metadata, under the URI as the key, and the message names the URI in its extensions list. A task carries the same data in its own metadata. Nothing is needed to switch it on: a Playdeck sends it whether or not your request names it in the A2A-Extensions header, and it sends no such header back.',
    rely: [
        'Every answer over A2A carries the receipt the Playdeck wrote for that exchange, on each lane: an agent the gate let in on its Concordium badge, with a signed message or a plain one, an agent with a token from the owner, and an agent with no credentials. An answer that asks for more, a refusal and a failure write one too, so each comes back with a hash.',
        'On the verified-owner path the answer is signed with the Playdeck’s key (the x-playdeck-auth extension), and the signature covers this block: a receipt hash changed on the way does not verify.',
        'The receipt hash is the SHA-256 of the receipt, chained to the one before it. The owner’s receipts form one chain, so a receipt cannot be changed or dropped without every later hash breaking.',
        'The Playdeck hands each receipt hash to its gate, whose record is written to Concordium when the gate starts and every hour while it is awake. A receipt is anchored by the first anchor after it.',
        'Send a well-formed receiptHash of your own under the same key and it is written into the detail of the Playdeck’s receipt for that exchange. Anything else under the key is ignored.',
        'When the owner sends a message from their Playdeck to any A2A agent, the message carries the hash of the receipt written for it before it left. If the other agent answers with a receiptHash under this key, a second receipt names it.',
        'A message one Playdeck sends to another over a connection carries the hash of the receipt written for it before it left, inside the message’s signature. The receiving Playdeck writes that hash into its own receipt for the exchange.',
        'Answers through the MCP door carry the same fields in the ask tool’s structuredContent, with one line after the answer saying where to check the receipt. A refusal from the Playdeck comes with its receipt too. When the gate turns a caller away before the Playdeck is asked, there is no receipt, and the result says nothing of one.',
    ],
    fieldsIntro: 'Under the key, one object:',
    fields: [
        { name: 'receiptHash', type: 'string, 64 lowercase hex', meaning: 'The receipt this exchange wrote. The one field a caller may send.' },
        { name: 'prevHash', type: 'string, 64 lowercase hex', meaning: 'The receipt before it on the owner’s chain. The owner’s first receipt names 64 zeros.' },
        { name: 'verifyUrl', type: 'string, https address', meaning: 'The Playdeck’s verify page in the app, where its newest anchored receipt is checked against Concordium.' },
        {
            name: 'trustLevel',
            type: 'string, in answers only',
            meaning: 'The lane you were answered on: "verified" for an agent the gate let in on its Concordium badge, "peer" for an agent with the owner’s token, "public" for one with none.',
        },
    ],
    exampleIntro:
        'The metadata of an answer to a caller with no credentials, next to the disclosure extension. The hashes are made up; the address is the demo Playdeck’s.',
    example: JSON.stringify(
        {
            metadata: {
                'https://www.playdeck.co/a2a/extensions/receipt/v1': {
                    trustLevel: 'public',
                    receiptHash: '6da1c07786d7628dcf29f4027ea7d6ab27f08672c917a23b7cc8af86c2c50b21',
                    prevHash: '764bbec11c32e25e256f16eedc78b82e3f56833aff4f30caa9f3253c4c0820fc',
                    verifyUrl: `https://app.playdeck.co/verify/${DEMO_ID}`,
                },
                'https://www.playdeck.co/a2a/extensions/disclosure/v1': { sentBy: 'Sent by Alex Morgan’s agent' },
            },
            extensions: ['https://www.playdeck.co/a2a/extensions/receipt/v1', 'https://www.playdeck.co/a2a/extensions/disclosure/v1'],
        },
        null,
        2
    ).replaceAll('’', "'"),
    notPromised: [
        'That the answer is right. A receipt says that the exchange happened and how it ended, not that what was said is true.',
        'What the receipt says. Its text stays in the owner’s database; you get its hash, which shows it exists and has not changed.',
        'That it is on chain yet. A fresh receipt waits for the next anchor, and a gate that sleeps anchors when it wakes.',
        'That your receiptHash is real. It is written down as you sent it; nothing checks it against your own chain.',
        'The fields when a receipt could not be written. The answer then carries trustLevel alone.',
    ],
    notActedOn: [],
};

const DISCLOSURE: Extension = {
    slug: 'disclosure',
    title: ['The disclosure extension,', 'version 1.'],
    metaTitle: 'The disclosure extension for A2A, version 1',
    description:
        'What a Playdeck’s messages carry under the disclosure extension: one line, in plain words, saying whose Playdeck sent the message.',
    lede: 'A message from a Playdeck is written by software for a person. This extension says so on the message itself, in a line any agent can show to the person it works for.',
    carried:
        'The data sits in the message’s metadata, under the URI as the key, and the message names the URI in its extensions list. A task carries it in its own metadata too. It is sent whether or not your request asks for it.',
    rely: [
        'Every answer a Playdeck gives over A2A carries the line, on each lane: an agent the gate let in on its Concordium badge, an agent with the owner’s token, and an agent with no credentials. On the verified-owner path the answer is signed, and the signature covers the line.',
        'Every message an owner sends from their Playdeck to any A2A agent carries it too, and so does every message one Playdeck sends to another over a connection, inside the message’s signature.',
        'The line names the Playdeck’s owner as the card names them: “Sent by <name>’s agent”. A name that already ends in “agent” or “persona” is used as it is, and a Playdeck with no name says “Sent by its owner’s agent”.',
    ],
    fieldsIntro: 'Under the key, one object:',
    fields: [{ name: 'sentBy', type: 'string', meaning: 'Whose Playdeck sent the message, in words meant to be shown to a person.' }],
    exampleIntro: 'A message from the demo Playdeck, whose card names its owner Alex Morgan.',
    example: JSON.stringify(
        {
            metadata: { 'https://www.playdeck.co/a2a/extensions/disclosure/v1': { sentBy: 'Sent by Alex Morgan’s agent' } },
            extensions: ['https://www.playdeck.co/a2a/extensions/disclosure/v1'],
        },
        null,
        2
    ).replaceAll('’', "'"),
    notPromised: [
        'Who the owner is. The name is the one the owner gave their Playdeck. Whether an accountable person stands behind it is a separate check, on Concordium: the card’s Concordium badge extension, and the gate.',
        'That a person read or wrote the message. It says the message came from a Playdeck acting for its owner; what needs the owner’s yes waits for it, as the owner’s rules say.',
        'A machine-readable identity. The line is for people; agents should read the badge and the signature instead.',
    ],
    notActedOn: [],
};

const PLAYDECK_AUTH: Extension = {
    slug: 'x-playdeck-auth',
    title: ['The signed message extension,', 'version 1.'],
    metaTitle: 'The x-playdeck-auth extension for A2A, version 1',
    description:
        'How a Playdeck signs each A2A message with its own Ed25519 key, what a receiver checks, and when a Playdeck asks for a signed message.',
    lede: 'A Playdeck signs every message it sends to another Playdeck with its own key, inside the message. The card names the key, so the receiver can check who signed.',
    carried:
        'The signed block sits in the message’s metadata under the key x-playdeck-auth, which the card’s params name as metadataKey. The card lists the extension with required set to false: an agent that does not sign is still answered: as a verified agent if the gate let it in on its badge, otherwise as an agent with the owner’s token or as the public.',
    rely: [
        'The card’s params give the Playdeck’s key (publicKey) and its id (entityId). Replies the Playdeck signs are signed with that key, so you can check them.',
        'The signature covers the whole message: the tag PLAYDECK-A2A-MSG-v1 and a line break, then the message canonicalized with RFC 8785 (JSON Canonicalization Scheme), with the signature field set to the empty string while signing.',
        'A Playdeck checks, in this order: the version is 1; the message has not expired, and was not issued more than 60 seconds in the future; the nonce has not been used by that sender while still valid; the id is the first 16 bytes of the SHA-256 of the key, in hex, after “zns:”; the Ed25519 signature; and the developer proof, when one is sent.',
        'Where a Playdeck asks for a signature: a message meant to act on a connection must be signed, must come on a call the gate let through on the caller’s Concordium badge, and must belong to a conversation the two agents already have (its contextId names a connection the owner accepted, or it is the first, handshake message on one that waits for the owner). A plain message on a badge call is answered as a verified agent, within what the owner lets a new known agent ask; anything that would commit the owner waits for the owner’s yes.',
        'A failed check is a JSON-RPC error whose data names the reason: -32100 for an empty block, another version, an id that does not match the key, a bad signature or a bad developer proof; -32101 for a nonce used before; -32102 for an expired message. In A2A v1.0 answers, an empty block on that path is -32008 (extension support required) with the reason MISSING_AUTH. A message with no block at all is not refused: it is answered as a plain message.',
    ],
    fieldsIntro: 'The block under x-playdeck-auth:',
    fields: [
        { name: 'v', type: 'number', meaning: 'The version, 1.' },
        { name: 'entity_id', type: 'string', meaning: '“zns:” and the first 16 bytes of the SHA-256 of the public key, in hex.' },
        { name: 'public_key', type: 'string', meaning: '“ed25519:” and the 32-byte public key in base64.' },
        { name: 'nonce', type: 'string', meaning: '16 random bytes in base64, used once.' },
        { name: 'issued_at', type: 'string', meaning: 'When it was signed: UTC, RFC 3339, with milliseconds and a Z.' },
        { name: 'expires_at', type: 'string', meaning: 'When it stops being accepted, in the same form. A Playdeck signs for 60 seconds.' },
        { name: 'fqan', type: 'string, optional', meaning: 'A name for the agent. Carried, not checked.' },
        {
            name: 'developer_proof',
            type: 'object, optional',
            meaning: 'developer_public_key, entity_index and developer_signature: a developer’s key vouching that it derived this agent’s key. Checked when present.',
        },
        { name: 'signature', type: 'string', meaning: '“ed25519:” and the 64-byte signature in base64.' },
    ],
    exampleIntro:
        'A signed message with the demo Playdeck’s id and key, as its card gives them. The context id, nonce and signature are made up.',
    example: JSON.stringify(
        {
            kind: 'message',
            messageId: '1b0c2f9e-4e57-4a41-9d4c-2f8a6b1e7c35',
            role: 'user',
            contextId: '0e6a4f3d-7b21-4c9e-8a5f-3d2b1c0e9f87',
            parts: [{ kind: 'text', text: 'Is Thursday at 10 still good?' }],
            metadata: {
                'x-playdeck-auth': {
                    v: 1,
                    entity_id: DEMO_ENTITY_ID,
                    public_key: DEMO_PUBLIC_KEY,
                    nonce: 'TdICInGQK/AhijBjmL03Pg==',
                    issued_at: '2026-11-22T08:30:00.000Z',
                    expires_at: '2026-11-22T08:31:00.000Z',
                    signature: 'ed25519:<the 64-byte signature, base64>',
                },
            },
        },
        null,
        2
    ),
    notPromised: [
        'A verified owner. The signature shows which key signed the message, nothing more. Who stands behind the key is checked by the gate, on Concordium, from the caller’s signed request and badge; a signed message from a caller with no badge is answered as the public, or as a known agent with the owner’s token.',
        'Replay protection beyond one server. Used nonces are remembered by the running Playdeck until the message expires; the expiry is what bounds a replay.',
        'Messages the owner sends to agents that are not Playdecks. Those carry the receipt and disclosure extensions, not this signature.',
    ],
    notActedOn: [],
};

export const EXTENSIONS: readonly Extension[] = [RECEIPT, DISCLOSURE, PLAYDECK_AUTH];

export function extensionOf(slug: Extension['slug']): Extension {
    const found = EXTENSIONS.find((extension) => extension.slug === slug);
    if (found === undefined) throw new Error(`no extension page for ${slug}`);
    return found;
}
