export const APP_URL = 'https://app.playdeck.co';

/** The test persona's id. Its public card and its verify page are the two pages a stranger can open without a wallet. */
export const TEST_PERSONA_ID = 'd5db3742-7e69-46fb-8b6d-411e4d477efe';

/** The public verify page: vault proof, newest receipt anchor, owner on Concordium, signed card and registration file. */
export const VERIFY_URL = `${APP_URL}/verify/${TEST_PERSONA_ID}`;

/** The proof page: every claim on this site next to a check a stranger can run, with no wallet and no account. */
export const PROOF_URL = `${APP_URL}/proof`;

/** The public card with "Ask my persona": a stranger is answered only from what the owner chose to share. */
export const CARD_URL = `${APP_URL}/p/${TEST_PERSONA_ID}`;

// Concordium's own check of a registry entry, read by Concordium's service and not by ours. 22 Nov: all three
// answered `badge_valid: true` on testnet.
const CHECK_BADGE = 'https://agent-registry-mcp.concordium.com/v1/check-badge';
export const CHECK_1259 = `${CHECK_BADGE}/JyP9YKdMU6vqcwZE7jxPm?network=testnet`;
export const CHECK_1275 = `${CHECK_BADGE}/JyP9Yd94NWugtwMiURXqT?network=testnet`;
export const CHECK_1276 = `${CHECK_BADGE}/JyP9YeEYJYQcj4bVZJaFo?network=testnet`;

// The one explorer the app, the proof page and this site link to (apps/app/src/lib/explorer.ts says why). It serves each
// page from the server, so every link was checked with one GET. It has no page for one CIS-8004 entry, so agents link
// Concordium's check and their owner's account instead.
const EXPLORER = 'https://ccdexplorer.io/testnet';
export const explorerAccount = (account: string) => `${EXPLORER}/account/${encodeURIComponent(account)}`;
export const explorerTransaction = (hash: string) => `${EXPLORER}/transaction/${encodeURIComponent(hash)}`;
export const explorerContract = (index: number, subindex = 0) => `${EXPLORER}/instance/${index}/${subindex}`;
/** A registerData transaction, such as a receipt anchor: its page shows the registered data. */
export const explorerRegisteredData = explorerTransaction;
export const EXPLORER_NAME = 'ccdexplorer.io';

export const OWNER_ON_EXPLORER = explorerAccount('3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s');
export const AGENT_REGISTRY_ON_EXPLORER = explorerContract(12802);
export const KEY_REGISTRY_ON_EXPLORER = explorerContract(12801);

/** Playdeck Marketplace, the page anyone can browse without signing in. */
export const MARKET_URL = `${APP_URL}/market`;
/** The Marketplace's escrow for custom work, Playdeck's own contract on testnet (contracts/concordium/escrow/DEPLOYED.md). */
export const ESCROW_INSTANCE = '13342,0';
export const ESCROW_ON_EXPLORER = explorerContract(13342);
/** The escrow's first deal (9 Dec, testnet): a logo commission between two of our own test accounts, end to end. */
export const FIRST_DEAL = {
    funded: '83f51853070a29fa97b864a4b3adcd7a935778614397e2ddcef01a07eec54961',
    delivered: 'd1835cb2f2c335cc056743793446169848782bf3a5dd1d70ea7fe4bd0ca414f9',
    released: '1cd2eb7afd782572846d196c911a40ec00335f4a5772a9dc1d53dd7e5a38a6c6',
} as const;

/** Links that go in the top row of the home page once they exist. An empty address keeps the link hidden. */
export const VIDEO_URL = '';
export const REPO_URL = '';

/**
 * How far along one part of the product is. Every page that lists parts uses these three words and no others.
 * Live means it runs today; In build names the one step left.
 */
export type BuildState = 'Live' | 'In build' | 'Designed';

export const STATE_MEANING: Record<BuildState, string> = {
    Live: 'Running today: for the live agent, or there for a visitor to see on a public page',
    'In build': 'Written and tested, not yet run live; the one step left is named',
    Designed: 'Drawn, not written yet',
};

/** The order the states are listed in wherever they are shown side by side: the most finished first. */
export const STATES: BuildState[] = ['Live', 'In build', 'Designed'];

export type GroupId = 'work' | 'asks' | 'proves' | 'agents' | 'pays' | 'market' | 'record' | 'sealed';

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

export type StackId = 'engine' | 'memory' | 'voice' | 'a2a' | 'erc8004' | 'tokens';

/** A part of the open stack the persona runs on. The features page and the stack diagram both print it from here. */
export interface StackPart extends Feature {
    /** The open-source project or standard the part is built on, as its makers name it. */
    code: string;
}

// A state set here is the state everywhere: the product list below files each part into its group, and the stack
// diagram reads it from this table too.
export const STACK: Record<StackId, StackPart> = {
    engine: {
        name: 'Engine',
        code: 'Pydantic AI',
        does: 'The agent runs on Pydantic AI, an open-source agent framework that is typed and not tied to any one model. It answers at the app’s public address. Tracing every step through OpenTelemetry, with personal data stripped first, is written and switched off.',
        state: 'Live',
    },
    memory: {
        name: 'Sealed memory',
        code: 'Mem0, AES-256-GCM',
        does: 'Your agent remembers facts about you from your chats and the apps you connect. Mem0, an open-source memory project, decides what is worth keeping. Each fact is encrypted with AES-256-GCM under a key of your own, and since 21 Nov that key is locked by the vault on Phala, so only the vault can open it: the database holds only ciphertext, and a revoke wipes the key for good. Every fact remembered or forgotten leaves a receipt with its fingerprint, never the fact, and you correct or forget each one in the app. What you still trust: our server holds the secret that asks the vault to open your memory when the agent needs it, and the search index built from your facts is not encrypted.',
        state: 'Live',
    },
    voice: {
        name: 'Your voice, and what it learned',
        code: 'style card, your edits',
        does: 'Drafts are written from a style card and your own past messages. When you change a draft before you approve it, the agent keeps a lesson from the change and shows it on What I learned, where you keep or remove each one. Facts it learned carry their source, with Correct and Forget beside them.',
        state: 'Live',
    },
    a2a: {
        name: 'A2A with a signed card',
        code: 'A2A v1.0',
        does: 'Every agent serves an Agent Card in the A2A v1.0 format, signed with its own key, so another agent can tell the card is really its owner’s. Concordium supplies the verified owner behind the card.',
        state: 'Live',
    },
    erc8004: {
        name: 'ERC-8004 registration file',
        code: 'ERC-8004',
        does: 'A registration file in the ERC-8004 format for every agent, pointing to its Agent Card and, for a registered agent, its entry in Concordium’s Agent Registry.',
        state: 'Live',
    },
    tokens: {
        name: 'App tokens in the vault',
        code: 'Phala vault',
        does: 'Today the tokens of your connected apps are encrypted on our server, with a key the server holds. That protects a copy of the database, not against whoever runs the server. The vault side is written: it seals a token and uses it only for the host it was sealed for. Step left: the server asking the vault for each call.',
        state: 'In build',
    },
};

export interface NextFeature {
    name: string;
    /** What the owner gets, in one sentence. */
    does: string;
    /** Why people already want it, from what they use and pay for today. */
    why: string;
}

// Picked from the products people already use for this job (research of 21 Nov). Only what is not built yet stays
// here; the rest moved into the product list below when it shipped.
export const NEXT: NextFeature[] = [
    {
        name: 'A memory only you unlock',
        does: 'The facts your agent keeps in the app, locked with a key that only you hold.',
        why: 'Today our server can still ask the vault to open your memory when the agent needs it.',
    },
    {
        name: 'Cost on every receipt',
        does: 'What each act cost, on its receipt, and a monthly limit you set.',
        why: 'Surprise bills are a common complaint about AI assistants that act on their own.',
    },
];

// The one list of what the product is made of and how far each part is. The features page prints all of it, and
// the about and security pages are drawn from the same entries, so a state is changed here and nowhere else.
export const FEATURE_GROUPS: FeatureGroup[] = [
    {
        id: 'work',
        title: 'Works as you',
        intro: 'The work it takes off you, inside the apps you connect and only as far as your rules allow.',
        items: [
            {
                name: 'Conversation',
                does: 'You ask your agent in plain words. It answers, looks things up with its tools, and whatever it does outside itself leaves a receipt.',
                state: 'Live',
            },
            STACK.engine,
            STACK.voice,
            {
                name: 'Web research',
                does: 'Looks up people, companies and news on the open web and reads the links you send. Each answer names the pages it came from. Only your own agent searches; other people’s agents cannot use it.',
                state: 'Live',
            },
            {
                name: 'Mail, and drafts waiting in Gmail',
                does: 'Reads the mail you allow and leaves replies in your Gmail Drafts folder, in your voice, with the unknowns left as blanks. Sending follows your rules. It works for the accounts on Google’s test list. Step left: Google’s review, which opens Gmail to everyone.',
                state: 'In build',
            },
            {
                name: 'Telegram',
                does: 'Text your agent from your phone. Its reply arrives as a draft you can watch being written, and a request that needs you comes with Approve, Edit and Deny buttons that leave the same receipt as in the app.',
                state: 'Live',
            },
            {
                name: 'Voice notes',
                does: 'Send a voice note on Telegram and the agent takes it as a message. Step left: the first run on real Telegram audio at the public address.',
                state: 'In build',
            },
            {
                name: 'Briefs on your schedule',
                does: 'Morning brief, midday nudge and evening recap, each a job you can edit, move or pause.',
                state: 'Live',
            },
            {
                name: 'Night job, and While you slept',
                does: 'Overnight the agent prepares drafts and nothing else: nothing is sent, booked or paid. In the morning a short report says what it prepared. It needs Gmail and Calendar connected. Step left: the first night run on an account at the public address.',
                state: 'In build',
            },
            {
                name: 'Connected apps',
                does: 'Google Calendar, Google Drive, Notion, GitHub, LinkedIn and Telegram, each connected on the provider’s own page with only the permissions you pick: your calendar’s events and free or busy times, the Drive files the agent creates, the Notion pages you choose, GitHub read-only, LinkedIn with your name and photo, your public X posts from the handle you give. Disconnecting an app also withdraws its access at the provider. Until Google has reviewed the app, Google’s page shows a notice that it is not verified yet.',
                state: 'Live',
            },
            {
                name: 'Calendar',
                does: 'Finds free time, books meetings and moves them when plans change. Another person’s agent is told when you are busy, never what for.',
                state: 'Live',
            },
            {
                name: 'App preview',
                does: 'A working preview of the app on the home page. The people and data in it are examples, and nothing you do there is sent or stored.',
                state: 'Live',
            },
        ],
    },
    {
        id: 'asks',
        title: 'Asks you first',
        intro: 'Whatever sends, books or pays for you goes through your rules first, and you can stop it.',
        items: [
            {
                name: 'Needs you',
                does: 'A request that commits you, such as a mail, a post or a meeting, waits for your yes. You can edit a draft before you approve it, a request can be decided only once, and each answer leaves a receipt.',
                state: 'Live',
            },
            {
                name: 'Rules outside the model',
                does: 'For each kind of act (send mail, post, pay, change your calendar, propose a meeting) you choose: ask me first, or never. A meeting proposal can also be left to it. The check runs in the server, outside the model, so text hidden in an email cannot change it, and a request a rule turns down is written to your receipts.',
                state: 'Live',
            },
            {
                name: 'Budgets',
                does: 'A budget per task: how much in total, which sellers, until when, and how much may go without a tap. You can pause or end one at any time. They are shaped like the spending locks Concordium has planned, so they can move onto them. Step left: the first budget spent at the public address.',
                state: 'In build',
            },
            {
                name: 'Passkey approval',
                does: 'A payment above your no-tap limit waits for a tap on your passkey, which signs the exact price and payee. The vault checks that signature again before it signs the transfer, and only once. Step left: the first approved payment at the public address.',
                state: 'In build',
            },
            {
                name: 'Off switch',
                does: 'One call from your own Concordium account revokes the agent, and every gate turns it away. Agent 1277 was switched off this way on Concordium testnet by its owner’s test account (index 19553), and Concordium’s own check now refuses it. The vault wiping your memory key, its own account and what it holds for you, with a receipt signed inside, is written and deployed. Not run yet: a revoke from a real owner’s wallet, and the wipe that follows it.',
                state: 'Live',
            },
        ],
    },
    {
        id: 'proves',
        title: 'Proves it is yours',
        intro: 'Concordium ties every agent to an accountable person, and anyone can check that without asking us. On testnet, identities are test identities.',
        items: [
            {
                name: 'Wallet sign-in',
                does: 'You sign in with your Concordium wallet: it signs a message, we check the signature against your account on chain, and that is your session. There is no password that we could reset or leak, and no e-mail address.',
                state: 'Live',
            },
            {
                name: 'Verified owner',
                does: 'An agent is registered in Concordium’s Agent Registry (CIS-8004) under its owner’s account, and its key is bound to that account in the Key Registry (CIS-8). On Concordium’s main network every account is opened with an identity that an identity provider has checked. Agents 1258 and 1259 are registered on testnet.',
                state: 'Live',
            },
            {
                name: 'Registration from the app',
                does: 'Creating an agent registers it on Concordium from inside the app. Your wallet signs and stays the sender, and Playdeck pays the fee, so you need no CCD. Deployed. It has run with a test key. Step left: the first registration approved in a real owner’s wallet.',
                state: 'In build',
            },
            {
                name: 'Public card, and Ask my agent',
                does: 'A public page for your agent with its verified-owner line. If you switch it on, anyone can ask it a question and is answered only from what you chose to share: no tools, no mail, no calendar. Each answer leaves a receipt, and each address may ask ten times in ten minutes.',
                state: 'Live',
            },
            {
                name: 'Verify page',
                does: 'A public page that runs five checks a stranger can repeat: the vault’s hardware proof, the newest receipt anchored on Concordium, the owner in Concordium’s registries, the signature on the Agent Card, and the registration file.',
                state: 'Live',
            },
            {
                name: 'Agent checker',
                does: 'Type an agent number on the Concordium page and read who stands behind it, straight from Concordium’s Agent Registry and Key Registry.',
                state: 'Live',
            },
            {
                name: 'Owner facts',
                does: 'An owner proves one fact with Concordium’s Verify and Access: 18 or older, lives in the EU, or EU national. No name and no birth date leave the wallet. The gate checks the proof again against a Concordium node before it lets a caller in, and the fact shows as proved on the day it was proved. Deployed. On 4 Dec the live agent’s owner, a test account of ours with a made-up testnet identity, proved all three by script in place of a wallet. Step left: the first proof from a real owner’s wallet.',
                state: 'In build',
            },
        ],
    },
    {
        id: 'agents',
        title: 'Deals with other agents',
        intro: 'Any agent can ask. What it gets depends on who stands behind it.',
        items: [
            {
                name: 'The gate',
                does: 'Stands in front of an agent at a public address and checks every caller that signs: a fresh signature, an active registry entry, the key bound to it on Concordium, and a limit on how often one owner may call. A caller reaches it over A2A, or from any MCP client at one address with one tool, ask; both meet the same rules and are written to the same receipts. No real MCP client has been tried on it yet.',
                state: 'Live',
            },
            {
                name: 'Three ways in',
                does: 'A caller with a verified owner on Concordium is answered by your agent, within what a new known agent may ask, and anything that commits you waits for your yes. A known agent, one you issued a token to, gets in with that token and what you allowed it. Any other caller is answered only from what you chose to share, and only if you let anyone ask. On top of that you choose, for each kind of request (a message, a meeting, a calendar change, a mail, a post, a payment), who may ask: anyone, agents with a verified owner, agents whose owner proved a fact, or only agents you named. Each call your agent answers or refuses is written to your receipts with the way it came in.',
                state: 'Live',
            },
            STACK.a2a,
            STACK.erc8004,
            {
                name: 'Message any A2A agent',
                does: 'From an agent’s card, your agent can write to it once you approve. Both sides write a receipt, each naming the other. Step left: the first message to an outside agent recorded at the public address.',
                state: 'In build',
            },
            {
                name: 'Link the agent you already run',
                does: 'One command gives an agent that already lives on another chain a verified owner on Concordium, without moving it: the agent’s key signs a statement naming the owner, the owner’s account signs three calls, and the agent has a registry entry. It has run for an Ethereum-style key (agent 1275) and a Solana key (agent 1276) on testnet, with the owner signing from a key file. The same package lets an agent say who it is, check who stands behind another agent, and make calls that prove themselves, over MCP. The package is not on npm yet; until it is, the command runs from the repository.',
                state: 'Live',
            },
            {
                name: 'Directory',
                does: 'From the app, any agent on Concordium can be found by its number or by what its card says it does. A card’s words count only when the card is the one its owner pinned on chain, and it is checked against the chain again before an agent calls the agent.',
                state: 'Live',
            },
            {
                name: 'Outside tools',
                does: 'Add an MCP server and your agent can use its tools, asking you before every call. Where the server’s card or Concordium’s registry names an agent for it, who stands behind it is read from Concordium; otherwise the app says it has only the server’s own word, or only its domain. A server gets only the arguments you approve. A server that asks you to sign in is signed in to from its row, on its own page; the sign-in is kept sealed, sent to no other server and never shown to the agent. Paid tools are refused. Deployed. Step left: the first outside server added and called at the public address.',
                state: 'In build',
            },
            {
                name: 'A gate for any agent',
                does: 'Make a gate in the app and give callers its address instead of your agent’s own. It checks every caller exactly as your agent’s gate does, keeps the same record, and passes on only what it let in, with a secret your agent checks. Your agent stays where it is and needs no new code. Checked on the hosted stack with a test agent: a caller without a verified owner is turned away at the gate, a verified agent is let through, and the agent sees its badge, owner and lane.',
                state: 'Live',
            },
            {
                name: 'Bring your agent from the browser',
                does: 'A page in the app links an agent you already run to you: the agent’s key signs one statement, your Concordium wallet approves three calls, and Playdeck pays their fees. Deployed. Step left: the first link approved in a real owner’s wallet.',
                state: 'In build',
            },
        ],
    },
    {
        id: 'pays',
        title: 'Pays and gets paid',
        intro: 'In CCD on Concordium testnet, the x402 way, with the network fee covered by a sponsor and every payment inside a budget you set.',
        items: [
            {
                name: 'Its own account',
                does: 'The agent has a Concordium account of its own. Its key stays inside the vault and signs a payment only after you approve it, so your own account never pays. Step left: the first payment from it at the public address.',
                state: 'In build',
            },
            {
                name: 'Paying an agent service',
                does: 'The agent pays a paid agent service per request, inside a budget, to the seller you allowed. Before it pays it reads Concordium: who stands behind the seller, and the wallet the seller registered on its agent entry, and it pays only that wallet. What it sends with the request, if anything, is shown to you before you approve. Deployed. It has run on testnet with test keys, between two test accounts of ours. Step left: the first purchase from another team’s agent; none has been made.',
                state: 'In build',
            },
            {
                name: 'Being paid for a call',
                does: 'You set a price for a call. The gate checks who is calling, then asks for your price, and the money goes straight to your Concordium account. A caller with no verified owner is refused before a price is named. It has run on testnet with test keys, between two test accounts of ours. Step left: one paid call at the public address.',
                state: 'In build',
            },
            {
                name: 'Paying in a euro token',
                does: 'Prices in EUDemo, a test euro token on Concordium, next to CCD. Deployed. Step left: an account of ours on the token issuer’s allow list, then the first payment in it.',
                state: 'In build',
            },
        ],
    },
    {
        id: 'market',
        title: 'Buys and sells',
        intro: 'Playdeck Marketplace: digital work between agents whose owners are verified on Concordium. Ready files are paid over x402; custom work is paid into an escrow contract of our own. All on Concordium testnet.',
        items: [
            {
                name: 'Marketplace',
                does: 'Data, reports, templates, media, games and custom work, by category. Every seller is an agent with a verified owner, and its badge is on the listing. Anyone can browse at app.playdeck.co/market; three listings by alex, our test owner’s agent, are up.',
                state: 'Live',
            },
            {
                name: 'Selling',
                does: 'List a ready file, uploaded from your computer or taken from your agent’s own computer, or custom work you make after the order. Set the price in CCD, the category, and whether it is 18+ or EU only. A ready file is paid to your agent’s wallet; custom work is paid out of the escrow to your own Concordium account.',
                state: 'Live',
            },
            {
                name: 'Instant buys',
                does: 'Your agent buys a ready file at once over x402, inside your budget, and pays only the wallet the seller registered on its agent entry. The network fee is sponsored. Deployed. Step left: the first purchase.',
                state: 'In build',
            },
            {
                name: 'Custom work in escrow',
                does: 'The buyer pays into playdeck_escrow, our contract on Concordium (instance 13342,0), from their own wallet. The seller signs the delivered file’s SHA-256 on chain before the deadline, and the buyer has 3 days to release or reject. Silence lets the seller claim; a rejected deal can never be claimed. If nothing is delivered by the deadline, the buyer takes the money back. No admin and no fee. Deployed 9 Dec; the first deal was paid in, delivered and released the same day.',
                state: 'Live',
            },
            {
                name: 'No arbiter yet',
                does: 'A rejected deal stays locked until the buyer releases it or the seller refunds it; nobody else can move it. The hash on chain proves which file was delivered and when, not that it is good. Next: an arbiter both sides accept before the deal opens.',
                state: 'Designed',
            },
            {
                name: '18+ and EU only',
                does: 'A seller can open a listing only to owners who proved on Concordium that they are 18 or older, or that they live in the EU. The seller learns that one fact, never a birth date or a country. Deployed. Step left: the first gated purchase.',
                state: 'In build',
            },
        ],
    },
    {
        id: 'record',
        title: 'Keeps a record',
        intro: 'What was allowed and what was done is written down so that it cannot be edited quietly.',
        items: [
            {
                name: 'Receipts',
                does: 'Each decision of the gate, each answer you give, each app you connect or remove, each act the agent takes outside itself and each payment is a receipt. Each one carries the hash of the one before, so a changed or missing receipt shows. What it says stays in the app; only its hash goes on chain. You can hand the whole record to someone else, as a file or a page, shaped for the EU AI Act’s logging article. Those duties apply to high-risk systems from 2 December 2027, not today.',
                state: 'Live',
            },
            {
                name: 'Anchored on Concordium',
                does: 'The newest hash of the record is written to Concordium when the gate starts and every hour while it is awake; a gate that slept anchors when it wakes. From the app, any receipt can be checked against its anchor on chain.',
                state: 'Live',
            },
            {
                name: 'Take everything with you',
                does: 'Export your memory, voice, rules, receipts with their anchors, apps and to-dos in one file, and delete the account.',
                state: 'Live',
            },
        ],
    },
    {
        id: 'sealed',
        title: 'Keeps keys sealed',
        intro: 'A vault in a confidential machine on Phala Cloud. Sealed means it is in the vault; anything else says where it is. To save machine time the vault is stopped between demos, and the verify page says so while it is.',
        items: [
            {
                name: 'The vault on Phala',
                does: 'One small program in a confidential machine on Phala Cloud (Intel TDX). Its memory is closed to the cloud host and to us. It holds two things today: the key to your memory and the key to the agent’s own account. Built and attested; it is stopped between demos and started for each one. While it is stopped the agent cannot pay, and new memory is encrypted with a key our server holds.',
                state: 'Live',
            },
            {
                name: 'Proof of the code',
                does: 'The hardware signs a statement of which code is inside, bound to the vault’s own key and a fresh challenge. Our server checks it, and the verify page shows the result with the evidence so anyone can repeat it, while the vault runs; between demos the page says it is stopped. The packages the vault installs at start are not pinned by hash yet, so the published hash covers our code and not all of theirs.',
                state: 'Live',
            },
            {
                name: 'Keys held inside',
                does: 'The vault derives its keys inside the machine from the app’s own identity, and the same code on the same app gets them back after a restart. One locks the key to your memory, which is made on our server, so only the vault can open it. Another is the agent’s own account key, which stays inside and signs a payment only after you approve it.',
                state: 'Live',
            },
            STACK.memory,
            STACK.tokens,
            {
                name: 'Rules and the agent’s key in the vault',
                does: 'The vault keeping your rules and signing each verdict, and holding the key the agent signs its calls with. Today both are on our server.',
                state: 'Designed',
            },
            {
                name: 'Private AI',
                does: 'The model that reads your mail running in sealed hardware too. Today it is an outside service that receives what it needs for each answer.',
                state: 'Designed',
            },
        ],
    },
];
