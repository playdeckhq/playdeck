export const APP_URL = 'https://app.playdeck.co';

/** How far along one part of the product is. Every page that lists parts uses these four words and no others. */
export type BuildState = 'Live' | 'Built' | 'In build' | 'Designed';

export const STATE_MEANING: Record<BuildState, string> = {
    Live: 'On this site, on the app’s public address, or on Concordium testnet now',
    Built: 'Written and tested; on the public address, not yet checked there',
    'In build': 'Being written',
    Designed: 'Specified, not built yet',
};

/** The order the states are listed in wherever they are shown side by side: the most finished first. */
export const STATES: BuildState[] = ['Live', 'Built', 'In build', 'Designed'];

export type GroupId = 'work' | 'owner' | 'vault' | 'record';

export interface Feature {
    name: string;
    does: string;
    state: BuildState;
}

export interface FeatureGroup {
    id: GroupId;
    title: string;
    intro: string;
    items: Feature[];
}

export type StackId = 'engine' | 'memory' | 'voice' | 'a2a' | 'erc8004' | 'vaultKeys';

/** A part of the stack the persona is moving onto. The site prints it in several places, all from this one entry. */
export interface StackPart extends Feature {
    /** The open-source project or standard the part is built on, as its makers name it. */
    code: string;
    /** One or two sentences for the home page's list of open parts. */
    brief: string;
    /** The line in the home page's status list, which files it under its state. */
    status: string;
}

// A state set here is the state everywhere: the product list below files each part into its group, and the home
// page's open parts and status list and the stack diagram read it from this table too. When a state changes, check that `status` still
// says where the part runs.
export const STACK: Record<StackId, StackPart> = {
    engine: {
        name: 'Engine',
        code: 'Pydantic AI, OpenTelemetry',
        brief: 'The persona runs on Pydantic AI: open source, typed, and not tied to any one model. Every step can be traced with OpenTelemetry, and personal data is stripped before a trace leaves the server.',
        does: 'The persona runs on Pydantic AI, an open-source agent framework that is typed and not tied to any one model. Every step it takes, each tool it calls and each answer it gives, can be traced with OpenTelemetry, and personal data is stripped from a trace before it leaves the server. It is being built now, in place of the persona’s first engine.',
        status: 'The persona’s engine on Pydantic AI, open source and not tied to one model, answering on the public address since 21 Nov with the earlier loop kept as a fallback. Tracing through OpenTelemetry, with personal data stripped first, is ready and switched off',
        state: 'Live',
    },
    memory: {
        name: 'Sealed memory',
        code: 'Mem0, AES-256-GCM',
        brief: 'Mem0 decides what is worth remembering. Each fact is then encrypted under a key derived for its owner alone, so the database holds only ciphertext, and every change leaves a receipt with a fingerprint, never the fact.',
        does: 'Your persona remembers facts about you from your chats and the apps you connect. Mem0, an open-source memory project, decides what is worth keeping and what a new fact replaces. Each fact is then encrypted with AES-256-GCM under a key derived for you alone, so the database holds only ciphertext. Every fact remembered or forgotten leaves a receipt carrying its fingerprint, never the fact, and you see and forget each one in the app. The limits today: the master key your key is derived from is held by our server, so this protects copies of the database, not against the server itself, and it moves into the Phala vault next. The search index built from your facts is not encrypted; only the server’s own database role can read it.',
        status: 'Sealed memory: Mem0 decides what to remember from what you say, each fact is encrypted with a key of your own before it is stored, and every fact remembered or forgotten leaves a receipt with its fingerprint, never its content. You see and forget each one in the app. The key moves into the vault next',
        state: 'Live',
    },
    voice: {
        name: 'Persona voice',
        code: 'style card, your edits',
        brief: 'Drafts in your voice from a style card and your own past messages. Your twin learns from every edit you approve.',
        does: 'Your persona writes the way you do. It keeps a style card of how you write and uses your own past messages as examples. When you change a draft before approving it, the persona learns from the change: your twin learns from every edit you approve. How close it gets is measured as the share of drafts you approve unchanged against the ones you edit.',
        status: 'Persona voice: drafts from a style card and your own past messages, and you can edit a draft before you approve it. Learning from those edits is on the public address now, being checked there',
        state: 'In build',
    },
    a2a: {
        name: 'A2A with a signed card',
        code: 'A2A v1.0, Linux Foundation',
        brief: 'Talks to other agents over A2A v1.0, the open standard, and publishes a signed Agent Card so the other side can tell the card is really its owner’s.',
        does: 'Your persona talks to other agents over A2A v1.0, the agent-to-agent standard kept by the Linux Foundation. It publishes an Agent Card that says what it does and how to reach it, signed so that another agent can tell the card is really yours. Concordium supplies the verified owner behind the card.',
        status: 'A2A v1.0, the Linux Foundation’s agent-to-agent standard: every persona serves an Agent Card signed with its own key, and answers the v1.0 calls next to the earlier ones',
        state: 'Live',
    },
    erc8004: {
        name: 'ERC-8004 registration file',
        code: 'ERC-8004, x402',
        brief: 'A registration file in the ERC-8004 format points to the owner’s Concordium identity and declares the vault’s hardware attestation. A verified human behind it, a sealed vault under it, payable over x402.',
        does: 'A registration file in the ERC-8004 format describes the persona the way agents on Ethereum-style chains already read one. It points to the owner’s Concordium identity, declares that the persona’s vault proves its code by hardware attestation, and names x402 for payment: a verified human behind it, a sealed vault under it, payable over x402.',
        status: 'ERC-8004 registration file for every persona, pointing to its Agent Card and, for a registered persona, its Concordium registry entry. Pinning it on chain from the owner’s wallet comes next',
        state: 'Live',
    },
    vaultKeys: {
        name: 'Tokens and memory key in the vault',
        code: 'Phala vault',
        brief: 'The goal: your tokens never leave the vault. Today they are encrypted in our database with a key the server holds.',
        does: 'The goal: your tokens never leave the vault. A connected app’s token, and the master key that seals your memory, are held in the Phala vault and used only from there: the server asks the vault to make the call, and the vault sends a token only to the host it was sealed for. Today both sit with our server, encrypted with a key the server holds.',
        status: 'App tokens and the memory key held inside the Phala vault instead of our database and server',
        state: 'Designed',
    },
};

/** The order the home page lists the open parts in: inside the persona first, then what other agents see. */
export const STACK_ORDER: StackId[] = ['engine', 'memory', 'voice', 'a2a', 'erc8004', 'vaultKeys'];

export function stackIn(states: BuildState[]): StackPart[] {
    return STACK_ORDER.map((id) => STACK[id]).filter((part) => states.includes(part.state));
}

// The one list of what the product is made of and how far each part is. The features page prints all of it, and
// the about and security pages are drawn from the same entries, so a state is changed here and nowhere else.
export const FEATURE_GROUPS: FeatureGroup[] = [
    {
        id: 'work',
        title: 'What the persona does',
        intro: 'The work it takes off you. It acts inside the apps you connect, and only as far as your rules allow.',
        items: [
            {
                name: 'Conversation',
                does: 'You ask your persona in plain words. It answers, looks things up with its tools, and whatever it does outside itself leaves a receipt.',
                state: 'Built',
            },
            STACK.engine,
            {
                name: 'Web research',
                does: 'Looks up people, companies and news on the open web, and reads the links you send, through Parallel’s search. Each answer names the pages it came from. Only your own persona searches: other people’s agents cannot use it.',
                state: 'Built',
            },
            {
                name: 'Mail',
                does: 'Reads the mail you allow and drafts the replies in your voice. Sending follows your rules.',
                state: 'In build',
            },
            STACK.voice,
            {
                name: 'Calendar',
                does: 'Finds free time, books meetings and moves them when plans change. Another person’s persona is told when you are busy, never what for.',
                state: 'In build',
            },
            {
                name: 'Files',
                does: 'Looks things up in the Drive files you point it to when a reply needs them.',
                state: 'Designed',
            },
            {
                name: 'Apps',
                does: 'Google Calendar, Google Drive, Notion, GitHub, LinkedIn and Telegram are switched on at the app’s public address. Each connects on the provider’s own page, with only the permissions you pick: your calendar’s own events and free or busy times, the Drive files you open with it, the Notion pages you choose, GitHub read-only, LinkedIn with your name and photo only (posting is a separate yes), your public X posts from the handle you give, and Telegram to reach your persona from your phone. Disconnecting an app also withdraws its access at the provider. Until Google has reviewed the app, Google’s page shows a notice that it is not verified yet. Gmail joins after that review. First runs against real accounts are under way.',
                state: 'In build',
            },
            {
                name: 'Approvals',
                does: 'When another persona asks yours for something that commits you, such as a meeting, a mail or a post, it waits for your yes. Each answer leaves a receipt.',
                state: 'Built',
            },
            {
                name: 'Payments',
                does: 'Pays and is paid the x402 way, in CCD on Concordium testnet. Paying: the persona signs the request and pays a paid agent service inside your limit per payment. Being paid: you set a price for a call, the gate checks who is calling, then asks for your price, and the money goes straight to your Concordium account. A sponsor covers the network fee both ways, and a caller with no verified owner is refused before a price is even named. Paying in a stablecoin is designed.',
                state: 'Built',
            },
            {
                name: 'App preview',
                does: 'A working preview of the app on the home page. The people and data in it are examples, and nothing you do there is sent or stored.',
                state: 'Live',
            },
        ],
    },
    {
        id: 'owner',
        title: 'Who is behind it',
        intro: 'Concordium ties every persona to an accountable person, so the other side can check who is calling.',
        items: [
            {
                name: 'Verified owner',
                does: 'A persona is registered in Concordium’s Agent Registry under its owner’s account. On Concordium’s main network every account is opened with an identity that an identity provider has checked. Two personas are registered on testnet today, agents 1258 and 1259, where identities are test ones.',
                state: 'Live',
            },
            {
                name: 'Agent checker',
                does: 'Type an agent number and read who stands behind it, straight from Concordium’s Agent Registry and Key Registry.',
                state: 'Live',
            },
            {
                name: 'Directory',
                does: 'From the app, any agent on Concordium can be found by its number, by its badge, or by what its card says it does. A card’s words count only when the card is the one its owner pinned on chain, and it is checked against the chain again before a persona calls the agent.',
                state: 'Built',
            },
            {
                name: 'Registration from the app',
                does: 'Creating a persona registers it on Concordium from inside the app, signed by the owner’s wallet or, in testing, by a local test key.',
                state: 'Built',
            },
            {
                name: 'The gate',
                does: 'Stands in front of a persona and checks every caller: a fresh signature, an active badge, the key bound to that badge, and a limit on how often one owner may call. A caller that fails is turned away before it reaches the persona.',
                state: 'Live',
            },
            {
                name: 'Signed calls',
                does: 'A persona signs every call it makes with its own key, so the agent on the other side can run the same checks on it.',
                state: 'Built',
            },
            STACK.a2a,
            STACK.erc8004,
            {
                name: 'Wallet sign-in',
                does: 'You sign in with your Concordium wallet: it signs a message, we check the signature against your account on chain, and that is your session. There is no password that we could reset or leak, and no e-mail address.',
                state: 'Live',
            },
            {
                name: 'Link for other chains',
                does: 'One command binds an agent that already lives on another chain to a verified owner on Concordium, without moving it: the agent’s key signs a statement naming the owner, the owner’s account signs three calls, and the agent has a badge. It works today for Ethereum-style keys and for Solana keys, on testnet, with the owner signing from a testnet key file. The same package gives an agent three tools over MCP: say who it is, check who stands behind another agent, and make a call that proves itself. Approving in the owner’s wallet comes next.',
                state: 'Built',
            },
            {
                name: 'Owner facts',
                does: 'An owner proves one fact, such as being over 18, with a zero-knowledge proof. No name and no birth date leave the wallet.',
                state: 'Designed',
            },
        ],
    },
    {
        id: 'vault',
        title: 'What protects it',
        intro: 'A vault sealed in hardware on Phala Cloud, closed to the cloud host and to us. It is built, it ran there on 20 Nov with a proof that checks out, and for now it is started for tests and demos.',
        items: [
            {
                name: 'Sealed vault',
                does: 'The persona’s keys, your rules and your app tokens live in one small program inside a confidential machine on Phala Cloud (Intel TDX). Its memory is closed to the cloud host, and to us. First run on 20 Nov, when its hardware statement checked out against Intel’s roots. Until the app tokens move in, it is started for tests and demos and stopped in between.',
                state: 'Built',
            },
            {
                name: 'Proof of the code',
                does: 'The hardware signs a statement of which code is inside. The vault answers with it bound to its own key and to a fresh challenge; it has been checked against Intel’s roots, and the measured code hash is the one we published. Our server runs that check whenever the vault is up, and the app shows the result with the evidence, so anyone can repeat it.',
                state: 'Built',
            },
            {
                name: 'Keys born inside',
                does: 'The key that locks your app tokens, and the key that signs the persona’s receipts, are derived inside the machine from the app’s own identity. They never leave it; the same code on the same app gets them back after a restart.',
                state: 'Built',
            },
            {
                name: 'Private AI',
                does: 'The model that reads your mail runs in sealed hardware too, so your words are not sent to a model provider in the clear.',
                state: 'Designed',
            },
            {
                name: 'Rules outside the model',
                does: 'For each kind of act another agent can ask your persona for (propose a meeting, change your calendar, send mail, post, pay) you choose: ask me first, or never. A meeting proposal can also be left to it. The check runs in the server, outside the model, so text hidden in an email cannot change it, and a request a rule turns down is written to your receipts. Next: the vault keeps the rules and signs each verdict, and a spend limit joins them.',
                state: 'Built',
            },
            STACK.memory,
            STACK.vaultKeys,
            {
                name: 'Tokens today',
                does: 'Until apps are moved into the vault, the tokens of connected apps are encrypted in our database with a key the server holds. That protects a copy of the database. It does not protect them from whoever runs the server, which is what the vault is for.',
                state: 'Built',
            },
        ],
    },
    {
        id: 'record',
        title: 'A record you can check',
        intro: 'What was allowed and what was done is written down in a way that cannot be edited quietly, and you can always switch it off.',
        items: [
            {
                name: 'Decision log',
                does: 'Every decision the gate makes is written to a record in which each entry carries the hash of the one before it, so a changed or missing entry shows.',
                state: 'Live',
            },
            {
                name: 'Your own receipts',
                does: 'Each answer you give to an approval, each app you connect or remove, each thing the persona does outside itself because you asked or a rule allowed it, and each payment is a receipt in a chain of your own. What it says stays in the app. Only its hash goes into the record.',
                state: 'Built',
            },
            {
                name: 'Receipts on Concordium',
                does: 'Every hour the newest hash of the record is written to Concordium, so nobody, including us, can rewrite it later. From the app, any receipt can be checked against that hash on chain. The first anchors are on testnet.',
                state: 'Built',
            },
            {
                name: 'Off switch',
                does: 'Stop the persona from the app, from your wallet or at Google. Two of the three ways do not depend on us at all. Built so far: one call from your own Concordium account revokes the persona, every gate turns it away, and the vault wipes its tokens and rules when the server sees the revoke, with a receipt signed inside.',
                state: 'In build',
            },
        ],
    },
];
