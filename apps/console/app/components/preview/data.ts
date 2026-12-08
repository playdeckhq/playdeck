import {
    BookOpen,
    Bot,
    CalendarDays,
    Compass,
    Inbox,
    Lightbulb,
    LockKeyhole,
    MessagesSquare,
    PlugZap,
    ReceiptText,
    Settings,
    Sun,
    UserSearch,
    Users,
    WalletCards,
    type IconComponent,
} from '@/app/components/icons';

import type { AppId, PersonId } from '../Pictures';

// Everything on these pages is made up: the owner, the people, the companies, the times and the amounts. The
// preview's day is Monday 7 December 2026, and every date on every page is counted from it.

export type PageId =
    | 'today'
    | 'needs'
    | 'conversations'
    | 'calendar'
    | 'network'
    | 'creators'
    | 'bring'
    | 'teams'
    | 'playbook'
    | 'vault'
    | 'spending'
    | 'agent'
    | 'receipts'
    | 'learned'
    | 'settings';

/** The colour of a page's tile. Names and values are the app's (`--tone-*` in its globals.css). */
export type ToneName = 'amber' | 'blue' | 'green' | 'pink' | 'violet' | 'teal' | 'slate';

export interface NavItem {
    id: PageId;
    label: string;
    /** Settings sits under both groups, in none. */
    group: 'Agent' | 'You' | null;
    icon: IconComponent;
    tone: ToneName;
    /** The grey line beside the page's title. */
    note: string;
}

// The same rows, in the same order, with the same icons and colours as the app's sidebar
// (apps/app/src/app/dashboard/nav.ts). A page added there has to be added here by hand.
export const NAV: NavItem[] = [
    { id: 'today', label: 'Today', group: 'Agent', icon: Sun, tone: 'violet', note: 'Monday 7 December' },
    { id: 'needs', label: 'Needs you', group: 'Agent', icon: Inbox, tone: 'amber', note: 'What waits for your yes' },
    { id: 'conversations', label: 'Conversations', group: 'Agent', icon: MessagesSquare, tone: 'blue', note: 'With people, and between your agent and theirs' },
    { id: 'calendar', label: 'Calendar', group: 'Agent', icon: CalendarDays, tone: 'green', note: 'Meetings your agent is arranging' },
    { id: 'network', label: 'Network', group: 'Agent', icon: Compass, tone: 'pink', note: 'The people and services your agent knows' },
    { id: 'creators', label: 'Creators', group: 'Agent', icon: UserSearch, tone: 'violet', note: 'Creators to work with, who mentions you, and what is rising' },
    { id: 'bring', label: 'Bring your agent', group: 'Agent', icon: PlugZap, tone: 'amber', note: 'Give any agent a verified owner on Concordium' },
    { id: 'teams', label: 'Teams', group: 'Agent', icon: Users, tone: 'blue', note: 'Shared spaces with other people’s agents' },
    { id: 'playbook', label: 'Playbook', group: 'You', icon: BookOpen, tone: 'teal', note: 'How your agent should work for you' },
    { id: 'vault', label: 'Vault', group: 'You', icon: LockKeyhole, tone: 'blue', note: 'What your agent can reach, and the proof' },
    { id: 'spending', label: 'Spending', group: 'You', icon: WalletCards, tone: 'green', note: 'What your agent may spend, and every spend it asked for' },
    { id: 'agent', label: 'Your agent', group: 'You', icon: Bot, tone: 'pink', note: 'Its own page, mail, computer and channels' },
    { id: 'receipts', label: 'Receipts', group: 'You', icon: ReceiptText, tone: 'violet', note: 'Everything your agent did, and who decided' },
    { id: 'learned', label: 'What I learned', group: 'You', icon: Lightbulb, tone: 'amber', note: 'From your edits and chats, encrypted with your key' },
    { id: 'settings', label: 'Settings', group: null, icon: Settings, tone: 'slate', note: 'Your card, and who may reach your agent' },
];

export const NAV_GROUPS = ['Agent', 'You'] as const;

export function navItem(id: PageId): NavItem {
    const item = NAV.find((entry) => entry.id === id);
    if (item === undefined) throw new Error(`The preview has no page called ${id}`);
    return item;
}

export type PersonKey =
    | 'alex'
    | 'clara'
    | 'tom'
    | 'maya'
    | 'noah'
    | 'dana'
    | 'lena'
    | 'sofia'
    | 'oliver'
    | 'lucas'
    | 'juno'
    | 'aiyana';

export interface Person {
    name: string;
    /** Which drawing in /public/people stands for them. */
    face: PersonId;
    role: string;
}

export const PEOPLE: Record<PersonKey, Person> = {
    alex: { name: 'Alex Morgan', face: 'ava', role: 'Founder, Northwind' },
    clara: { name: 'Clara Jensen', face: 'clara', role: 'Partner, Lumen Studio' },
    tom: { name: 'Tom Becker', face: 'tomas', role: 'Studio owner' },
    maya: { name: 'Maya Lind', face: 'mia', role: 'Product designer' },
    noah: { name: 'Noah Park', face: 'noah', role: 'Runs a design studio of six' },
    dana: { name: 'Dana', face: 'emma', role: 'Launch lead, Northwind' },
    lena: { name: 'Lena Fischer', face: 'lena', role: 'Bookkeeper' },
    sofia: { name: 'Sofia Marin', face: 'sofia', role: 'Studio manager' },
    oliver: { name: 'Oliver Grant', face: 'oliver', role: 'Advisor' },
    lucas: { name: 'Lucas Meyer', face: 'lucas', role: 'Owner of a studio of four' },
    juno: { name: 'Juno Abara', face: 'juno-abara', role: 'Brand designer' },
    aiyana: { name: 'Aiyana Brooks', face: 'aiyana-brooks', role: 'Operations at a design agency' },
};

export const OWNER = {
    name: PEOPLE.alex.name,
    agent: 'alex',
    page: 'alex.playdeck.co',
    card: 'playdeck.co/p/alex-morgan',
    title: 'Founder',
    company: 'Northwind',
    place: 'Lisbon',
    bio: 'Building a booking tool for small design studios.',
    account: '3kBx…9fQ2',
    agentNumber: 1312,
};

/** What a row in "Needs you" shows on its left: a person, an app or a plain icon tile. */
export type QueueMark = { person: PersonKey } | { app: AppId };

export interface QueueItem {
    id: string;
    mark: QueueMark;
    title: string;
    tag: string;
    when: string;
    note: string;
    /** The words on the main button, and what the page says once it is pressed. */
    yes: string;
    yesDone: string;
    no: string;
    noDone: string;
}

export interface QueueSection {
    title: string;
    items: QueueItem[];
}

export const QUEUE: QueueSection[] = [
    {
        title: 'Decisions needed',
        items: [
            {
                id: 'draft-dana',
                mark: { person: 'dana' },
                title: 'Reply to Dana about the launch plan',
                tag: 'Draft ready',
                when: '07:15',
                note: '“Thursday works. I will bring the pilot numbers, and we can settle the date then.”',
                yes: 'Approve',
                yesDone: 'Sent to Dana',
                no: 'Decline',
                noDone: 'Draft to Dana dropped',
            },
            {
                id: 'cal-launch',
                mark: { app: 'calendar' },
                title: 'Add “Launch plan review” to your calendar',
                tag: 'Calendar',
                when: '08:02',
                note: 'Friday 11 December, 14:00 to 14:30. Nothing else is booked then.',
                yes: 'Approve',
                yesDone: 'Added to your calendar',
                no: 'Decline',
                noDone: 'Not added to your calendar',
            },
        ],
    },
    {
        title: 'Connection requests',
        items: [
            {
                id: 'conn-noah',
                mark: { person: 'noah' },
                title: 'Noah Park wants to connect',
                tag: 'Verified owner',
                when: 'Yesterday',
                note: 'Runs a design studio of six, and asked whether Northwind takes bookings for teams.',
                yes: 'Accept',
                yesDone: 'Connected with Noah Park',
                no: 'Decline',
                noDone: 'Request from Noah Park declined',
            },
        ],
    },
    {
        title: 'Meeting requests',
        items: [
            {
                id: 'meet-tom',
                mark: { person: 'tom' },
                title: 'Tom Becker suggested another time',
                tag: 'Counter offer',
                when: '08:40',
                note: 'Wednesday 9 December, 14:00 to 14:30, video call. Your calendar is free.',
                yes: 'Accept',
                yesDone: 'Meeting with Tom Becker confirmed',
                no: 'Decline',
                noDone: 'Meeting with Tom Becker declined',
            },
            {
                id: 'meet-maya',
                mark: { person: 'maya' },
                title: 'Intro with Maya Lind',
                tag: 'Proposal',
                when: 'Yesterday',
                note: 'Friday 11 December, 11:00 to 11:30, video call. Her agent proposed it after your thanks.',
                yes: 'Accept',
                yesDone: 'Intro with Maya Lind confirmed',
                no: 'Decline',
                noDone: 'Intro with Maya Lind declined',
            },
        ],
    },
];

export const QUEUE_ITEMS = QUEUE.flatMap((section) => section.items);
/** The two rows of the queue that are meetings. The Calendar page shows the same two, with the same buttons. */
export const MEETING_REQUESTS = ['meet-tom', 'meet-maya'];

export function queueItem(id: string): QueueItem {
    const item = QUEUE_ITEMS.find((entry) => entry.id === id);
    if (item === undefined) throw new Error(`The preview has no waiting item called ${id}`);
    return item;
}

export const TODOS = [
    { id: 'todo-dana', text: 'Follow up with Dana about the launch plan', from: 'From your playbook' },
    { id: 'todo-clara', text: 'Send Clara the pilot numbers before Thursday', from: 'From the thread with Clara Jensen' },
];

export type ReceiptKind = 'you' | 'rules' | 'turned';

export interface Receipt {
    id: string;
    day: 'Today' | 'Yesterday';
    time: string;
    /** The app it touched. Null when it touched none: a request turned away, or a spend. */
    app: AppId | null;
    text: string;
    kind: ReceiptKind;
    /** The rule or the decision behind it, as the detail panel words it. */
    why: string;
}

export const RECEIPT_KINDS: Record<ReceiptKind, string> = {
    you: 'You decided',
    rules: 'Your rules decided',
    turned: 'Turned away',
};

export const RECEIPTS: Receipt[] = [
    { id: 'r-pilot', day: 'Today', time: '09:12', app: 'calendar', text: 'Accepted “Pilot review” with Clara Jensen, Thursday 15:00', kind: 'you', why: 'You pressed Accept under “Needs you”.' },
    { id: 'r-news', day: 'Today', time: '08:47', app: 'gmail', text: 'Filed three newsletters under Reading', kind: 'rules', why: 'Rule: file newsletters, never answer them.' },
    { id: 'r-share', day: 'Today', time: '08:30', app: 'drive', text: 'Shared “Project overview” with Lumen Studio, view only', kind: 'rules', why: 'Rule: share a file view-only with someone you are already talking to.' },
    { id: 'r-contacts', day: 'Today', time: '07:58', app: null, text: 'Turned away a request to read your contacts', kind: 'turned', why: 'The agent that asked has no verified owner.' },
    { id: 'r-draft', day: 'Today', time: '07:15', app: 'gmail', text: 'Drafted a reply to Dana about the launch plan', kind: 'rules', why: 'Rule: draft replies, and ask before sending.' },
    { id: 'r-maya', day: 'Yesterday', time: '21:40', app: 'calendar', text: 'Offered Friday 11:00 to Maya Lind’s agent', kind: 'rules', why: 'Rule: propose a meeting alone. They still have to accept.' },
    { id: 'r-route', day: 'Yesterday', time: '18:05', app: null, text: 'Paid 0.40 CCD to flights.example, on the test network', kind: 'you', why: 'You approved this spend from the Lisbon trip budget.' },
    { id: 'r-thanks', day: 'Yesterday', time: '16:22', app: 'gmail', text: 'Sent “Thanks for the introduction” to Maya Lind', kind: 'you', why: 'You approved the draft as written.' },
    { id: 'r-hotel', day: 'Yesterday', time: '12:10', app: null, text: 'Paid 1.20 CCD to hotels.example, on the test network', kind: 'you', why: 'You approved this spend from the Lisbon trip budget.' },
    { id: 'r-phone', day: 'Yesterday', time: '11:03', app: null, text: 'Refused to give your phone number to another agent', kind: 'turned', why: 'Rule: never share your phone number.' },
];

export const CONNECTED_APPS: { app: AppId; name: string; reach: string }[] = [
    { app: 'calendar', name: 'Calendar', reach: 'Reads your calendar, adds an event when you say yes' },
    { app: 'gmail', name: 'Email', reach: 'Reads mail, drafts replies, sends when you say yes' },
    { app: 'drive', name: 'Drive', reach: 'Finds and reads files you point it to' },
];

export const OTHER_APPS: { app: AppId; name: string }[] = [
    { app: 'linkedin', name: 'LinkedIn' },
    { app: 'telegram', name: 'Telegram' },
    { app: 'x', name: 'X' },
    { app: 'github', name: 'GitHub' },
    { app: 'notion', name: 'Notion' },
];

/**
 * A short stand-in for a receipt hash, the same every time for the same receipt. Not a real hash.
 * FNV-1a, 32 bit: 2166136261 is its offset basis and 16777619 its prime.
 */
export function shortHash(id: string): string {
    let value = 2166136261;
    for (let i = 0; i < id.length; i += 1) value = Math.imul(value ^ id.charCodeAt(i), 16777619) >>> 0;
    const hex = value.toString(16).padStart(8, '0');
    return `${hex.slice(0, 4)}…${hex.slice(4)}`;
}

// Nothing is sent anywhere from this page. The agent answers from a short script: each reply says so and points at
// the page of the preview that covers what was asked. The first entry with a matching word wins.
const REPLIES: { words: string[]; reply: string }[] = [
    { words: ['playbook', 'rule'], reply: 'Your rules are on the Playbook page. I only act inside them.' },
    { words: ['mail', 'reply', 'draft', 'dana'], reply: 'The reply to Dana waits for your yes under Needs you. This is a preview, so nothing is sent.' },
    { words: ['meet', 'calendar', 'schedul', 'clara', 'tom', 'maya'], reply: 'Two meetings wait for your answer on the Calendar page. This is a preview, so nothing is booked.' },
    { words: ['vault', 'key', 'safe', 'privat', 'secur', 'seal'], reply: 'What I can reach is on the Vault page, with the proof beside it.' },
    { words: ['pay', 'spend', 'budget', 'money'], reply: 'One spend waits for your yes on the Spending page. It is test money, on the test network.' },
    { words: ['receipt', 'proof', 'history', 'overnight', 'did you'], reply: 'Everything I did leaves a receipt. Decide something here, then open Receipts.' },
    { words: ['need', 'wait', 'today'], reply: 'What waits for you is under Needs you, the most pressing first.' },
];
const FALLBACK_REPLY = 'This is a preview, so I can only show you around it. In the app I would start on that now, and ask before anything leaves your account.';

export function replyTo(text: string): string {
    const asked = text.toLowerCase();
    return REPLIES.find((entry) => entry.words.some((word) => asked.includes(word)))?.reply ?? FALLBACK_REPLY;
}
