import type { Feature } from '@/lib/product';

export const REPLICA_URL = 'https://playdeck-b6vx3.sprites.app';
export const DEMO_URL = 'https://playdeck-b6vx3.sprites.app/demo';
export const CODE_URL = 'https://github.com/0xSY3/playdeck-replica';

/** Each group's section id on the features page, so it can be linked to. */
export type ReplicaGroupId = 'work' | 'knows' | 'talks' | 'keys' | 'record' | 'vault';

export interface ReplicaGroup {
    id: ReplicaGroupId;
    title: string;
    intro: string;
    items: Feature[];
    /** Shown under the list: what the group still leaves to trust, or a limit that holds for all of it. */
    note?: string;
}

/**
 * The replica's parts as they stand on 28 November 2026. A state here may claim no more than the replica's own code and
 * its live machine show: Live runs there today or can be seen on its public page or demo, and In build names the step left.
 */
export const REPLICA_GROUPS: ReplicaGroup[] = [
    {
        id: 'work',
        title: 'What it does for you',
        intro: 'It acts only as far as your rules allow. Whatever they hold waits for you.',
        items: [
            {
                name: 'Rules',
                does: 'For each kind of act you choose whether it acts alone, asks you first or never acts, with a limit a day. A rule can be for one person. Where no rule fits it asks you, so a new ability is never used before you have seen it once. The check is plain code outside the model, so nothing the model reads can widen it.',
                state: 'Live',
            },
            {
                name: 'Needs you',
                does: 'What a rule holds waits on your page. You approve it, change its words and then approve, or decline it, and what you read is what runs. A request left for two days lapses. When you change a draft, it notes how you write for the next one.',
                state: 'Live',
            },
            {
                name: 'Suggested rules',
                does: 'The same choice three times in a row, for the same act and the same person, becomes a suggested rule. It changes nothing until you accept it, and it never suggests a free hand for an act that always needs your yes.',
                state: 'Live',
            },
            {
                name: 'Looking after issues',
                does: 'It watches the GitHub repositories you list and drafts a reply to new words from others, in your way of writing. Each draft meets your rules like anything else, so it waits for you until you allow it. Bots and your own words are passed over, and it drafts at most twenty an hour. Step left: listing the first repository.',
                state: 'In build',
            },
            {
                name: 'Keep it awake',
                does: 'A heartbeat each minute keeps its machine working day and night, switched on from your page. If the replica breaks, the hold lets go within five minutes, so a broken replica cannot keep the machine, and its bill, running.',
                state: 'Live',
            },
        ],
    },
    {
        id: 'knows',
        title: 'What it knows',
        intro: 'A graph of facts about you and the people and work around you. Each fact says where it came from, and you decide what anyone else hears.',
        items: [
            {
                name: 'Memory with sources',
                does: 'Facts about you, your people and your work, each kept with where it came from: your own words, a choice you made, or a profile you ticked. What strangers say is never taken as a fact, so nobody can teach it something by telling it.',
                state: 'Live',
            },
            {
                name: 'Private until you open it',
                does: 'Every fact starts private. You open the ones anyone may hear, and can close them again. Visitors get only the open ones.',
                state: 'Live',
            },
            {
                name: 'Forget',
                does: 'Forget a fact and its words are taken off the disk, not marked as deleted. The receipt records that a fact was forgotten, not the fact.',
                state: 'Live',
            },
            {
                name: 'Head start',
                does: 'Give it your own GitHub, LinkedIn or X and it reads the profile once. A fact taken from running text must quote words that are on the page, and nothing is kept until you tick it.',
                state: 'Live',
            },
            {
                name: 'Names to leave out',
                does: 'List the names it must not mention. It does not read them in, learn them or bring them up, and anything it would send with one in waits for your yes. A name counts inside longer words too, because names travel as handles and domains.',
                state: 'Live',
            },
        ],
    },
    {
        id: 'talks',
        title: 'Where it talks',
        intro: 'Your own page, its public page and other replicas today. Telegram, Slack, Gmail, Google Calendar, Notion and Google Drive are written and wait to be connected.',
        items: [
            {
                name: 'Your own page',
                does: 'Where you talk with it, answer what needs you, set its rules and look after its memory. You sign in with your passkey. Your talks are not written down: only the facts it learns from your own words are kept.',
                state: 'Live',
            },
            {
                name: 'Its public page',
                does: 'Anyone can talk to the replica there. It answers from the facts you opened and nothing else, and its only tool is taking a note for you. Each answer goes through your rules. It takes no messages until you open it.',
                state: 'Live',
            },
            {
                name: 'The demo',
                does: 'Your own page with a made-up person, running in your browser. Nothing you do there is sent.',
                state: 'Live',
            },
            {
                name: 'Meetings with another replica',
                does: 'Ask it for a time with someone and it offers their replica a few of your free times, inside the meeting hours you set. Theirs says which of them suit, and the earliest time both have waits for your yes on your page, and for theirs on their own. The times are compared by plain arithmetic with no model in it, and neither side is told why a time does not suit. In the demo, ask for ten minutes with Lena.',
                state: 'Live',
            },
            {
                name: 'Google Calendar',
                does: 'Once connected, the times your calendar shows as busy count when it offers times, and a meeting you approve is added to it, with nobody invited by it. What your events are about is never read. Until then it goes by your meeting hours and the meetings it set itself. Step left: connecting the calendar.',
                state: 'In build',
            },
            {
                name: 'Telegram',
                does: 'Pair your own chat with a code from your page; only that chat is heard. A request comes with Approve and Decline, or you reply in your own words to send those instead, and you can talk to it there too. Step left: connecting the bot.',
                state: 'In build',
            },
            {
                name: 'Slack',
                does: 'It asks you in a channel you choose, and posts there when your rules allow. A channel has other readers, so a request arrives as one line and a link to your page, not the words. Step left: connecting the workspace.',
                state: 'In build',
            },
            {
                name: 'Gmail',
                does: 'While your memory is open it reads new mail from people and drafts replies, kept with your key. A reply goes to the mail’s own sender and thread, never to an address the model chose, and always waits for your yes. Once it has read someone else’s words, no rule lets it act without your yes. Step left: connecting the mailbox.',
                state: 'In build',
            },
            {
                name: 'Notion and Google Drive',
                does: 'Ask it, and it searches the Notion pages you shared with it, or finds a file in your Drive by its name or the words in it. It only reads: nothing is written, moved or shared. What it finds was written by other people, so after reading it no rule lets it act without your yes. Step left: connecting the two.',
                state: 'In build',
            },
        ],
    },
    {
        id: 'keys',
        title: 'How it keeps your keys',
        intro: 'No account and no password. Your memory opens with a key made in your browser, and the keys to your apps are never on its machine.',
        items: [
            {
                name: 'Setup',
                does: 'One command makes its machine and opens its setup page, where you give a name and make a passkey. The first owner is whoever can read the one-time setup code on the machine, so a stranger who finds the address first cannot claim it.',
                state: 'Live',
            },
            {
                name: 'Locked memory',
                does: 'What it knows of you is encrypted on its disk with a key made in your browser. It opens with your passkey or your recovery key, for as long as you choose, up to a week. The machine never stores your key: it is lost when you lock the memory, when the machine restarts or when your time runs out. A line changed on the disk will not open.',
                state: 'Live',
            },
            {
                name: 'Recovery key',
                does: 'Made with your passkey at setup, for you to write down. It opens the memory when a passkey cannot.',
                state: 'Live',
            },
            {
                name: 'A new recovery key',
                does: 'If you may have shown your recovery key to someone, make another. Everything is encrypted again and the old key opens nothing. It is tested on a laptop. Step left: its first run live.',
                state: 'In build',
            },
            {
                name: 'App keys at the gateway',
                does: 'The keys to its apps are never on its machine. Each call that needs one goes through a gateway outside it, which adds the key on the way out, and a call to any other address is refused. The model and GitHub are reached this way today.',
                state: 'Live',
            },
        ],
        note: 'What you still trust: while the memory is open, its key is in the machine’s memory, so whoever runs the machine could read it then. Locked, the disk alone gives nothing away. The model service receives what each answer needs.',
    },
    {
        id: 'record',
        title: 'The record',
        intro: 'What it did, what it asked and what it turned away, one line each.',
        items: [
            {
                name: 'A receipt for each decision',
                does: 'Every act it did, held, refused or failed leaves a line, and so do your own choices: a declined request, new rules, unlocking the memory, opening or forgetting a fact.',
                state: 'Live',
            },
            {
                name: 'Linked by hash',
                does: 'Each line carries the hash of the line before it, so a changed, removed or reordered line shows. Your page names the first one that does not fit.',
                state: 'Live',
            },
            {
                name: 'Hashes, not words',
                does: 'A receipt keeps a hash of the words, not the words, because receipts are kept for good on a disk that is not locked.',
                state: 'Live',
            },
        ],
    },
    {
        id: 'vault',
        title: 'The vault on Phala',
        intro: 'This belongs to the Playdeck app, the earlier product, not to the replica. Its vault runs on Phala Cloud in Intel TDX: the hardware keeps its memory closed to the host, and signs which code is inside.',
        items: [
            {
                name: 'The key to your memory',
                does: 'Made on our server, then locked with a key derived inside the vault, so only the vault can open it.',
                state: 'Live',
            },
            {
                name: 'The replica’s own account key',
                does: 'It never leaves the vault.',
                state: 'Live',
            },
            {
                name: 'What runs inside',
                does: 'Our published code on dstack, over a base image pinned by its digest. The packages it installs at start are not pinned by hash yet.',
                state: 'Live',
            },
            {
                name: 'App tokens',
                does: 'Encrypted on our server, with a key the server holds. The vault side of moving them in is written. Step left: the server asking the vault for each call.',
                state: 'In build',
            },
            {
                name: 'Rules and the signing key',
                does: 'Your rules and the key that signs each verdict are on our server today. Step left: moving them into the vault.',
                state: 'In build',
            },
            {
                name: 'Notice before new code',
                does: 'Which code may receive the keys would change only after days of public notice, so the code cannot be swapped quietly.',
                state: 'Designed',
            },
        ],
        note: 'To save machine time the vault is off between demos until 8 December.',
    },
];
