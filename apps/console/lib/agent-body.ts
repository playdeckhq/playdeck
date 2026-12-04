import type { BuildState } from './product';

/** What an owner has proved on Concordium, lowest first. The agent's level in the API is named the same way. */
export type ProofLevel = 'none' | 'verified' | 'facts';

// The order of the levels: a part that needs one level is also there at every level above it.
const RANK: Record<ProofLevel, number> = { none: 0, verified: 1, facts: 2 };

export function reaches(level: ProofLevel, needs: ProofLevel): boolean {
    return RANK[level] >= RANK[needs];
}

export interface BodyPart {
    id: string;
    name: string;
    /** Where the part is reached, or its shortest description. `ada` is a made-up agent name. */
    address: string;
    does: string;
    needs: Exclude<ProofLevel, 'none'>;
    state: BuildState;
    /** For a part that is In build: the one step before it is live. */
    step?: string;
}

// The body runs at the public address and is tested, but no owner has verified through the browser wallet there
// yet. Until one has, a part says In build and names that step; change the state here and nowhere else.
const FIRST_OWNER = 'It goes live with the first verified owner.';

// Which level opens which part is decided in one place in the API (services/api/agent/power.py); this list follows it.
export const BODY_PARTS: BodyPart[] = [
    {
        id: 'page',
        name: 'Name and page',
        address: 'ada.playdeck.co',
        does: 'A name you pick and a public page that reads Concordium live: its badge, its verified owner, the facts proved and the last receipt anchor. No sign-in and no cookies.',
        needs: 'verified',
        state: 'In build',
        step: FIRST_OWNER,
    },
    {
        id: 'mail-in',
        name: 'Mail in',
        address: 'ada@mail.playdeck.co',
        does: 'An address of its own. Mail from senders you listed, with a passing sender check, reaches the agent. Everything else is held for you and never acted on.',
        needs: 'verified',
        state: 'In build',
        step: FIRST_OWNER,
    },
    {
        id: 'computer',
        name: 'Computer',
        address: 'Linux, asleep when idle',
        does: 'A Linux machine of its own that holds none of your keys. It is set to sleep ten minutes after the last command, and its files come back when it wakes. At this level it reaches package sites only.',
        needs: 'verified',
        state: 'In build',
        step: FIRST_OWNER,
    },
    {
        id: 'schedules',
        name: 'Schedules',
        address: 'Every weekday at 9',
        does: 'Tasks you set run on time, also while the computer sleeps. Each run leaves a receipt.',
        needs: 'verified',
        state: 'In build',
        step: FIRST_OWNER,
    },
    {
        id: 'channels',
        name: 'Channels',
        address: 'Telegram, Discord, Slack',
        does: 'A Telegram bot of its own, a command on Discord and mentions on Slack. A stranger is answered from your public facts only, and approvals happen in your own chat.',
        needs: 'verified',
        state: 'In build',
        step: FIRST_OWNER,
    },
    {
        id: 'memory',
        name: 'Memory',
        address: 'Read, correct, delete',
        does: 'What it learned about you and your work. You can read every line, correct it and delete it in the app.',
        needs: 'verified',
        state: 'Live',
    },
    {
        id: 'mail-out',
        name: 'Mail out',
        address: 'After your yes, each time',
        does: 'It sends only one-to-one mail that you approved, and a daily limit caps it. Nothing is sent on its own.',
        needs: 'facts',
        state: 'In build',
        step: FIRST_OWNER,
    },
    {
        id: 'web',
        name: 'Open web and browser',
        address: 'You take over to sign in',
        does: 'The computer may reach the open web, and a remote browser reads pages for it. You take over for a sign-in, and forms and purchases ask you first.',
        needs: 'facts',
        state: 'In build',
        step: FIRST_OWNER,
    },
    {
        id: 'wallet',
        name: 'Wallet and budget',
        address: 'Its own Concordium account',
        does: 'A low-balance Concordium account of its own with a budget you set. Above your limit a payment waits for your passkey.',
        needs: 'facts',
        state: 'In build',
        step: 'It goes live with its first payment.',
    },
];
