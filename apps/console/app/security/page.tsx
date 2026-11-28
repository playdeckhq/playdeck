import Link from 'next/link';

import { pageMetadata } from '@/lib/metadata';
import type { Feature } from '@/lib/product';
import { CODE_URL, DEMO_URL, REPLICA_URL } from '@/lib/replica-features';

import { Closing } from '../components/Closing';
import { FeatureRows } from '../components/Features';
import { PageShell } from '../components/PageShell';

export const metadata = pageMetadata({
    title: 'Security at Playdeck: who holds which key, and what you still trust',
    description:
        'Who holds which key for your replica, what each check stops, what you still have to trust, the vault on Phala as it stands today, and how to report a flaw.',
    path: '/security',
});

const WHERE_KEYS: { key: string; where: string }[] = [
    {
        key: 'The key to your memory',
        where: 'Made in your browser when you set up: 32 random bytes. It is kept only as the recovery key you write down and as a copy that your passkey alone can open; the machine holds that locked copy and cannot open it. While your memory is unlocked the key sits in the machine’s RAM, and it is wiped when you lock, when the time you chose runs out, or when the machine restarts',
    },
    {
        key: 'Your passkey',
        where: 'On your device. The machine keeps only its public half, asks a new question at each sign-in, and refuses an answer made for another site',
    },
    {
        key: 'Your recovery key',
        where: 'Yours to keep where you keep passwords. It opens the memory as your passkey does, so whoever has it can too',
    },
    {
        key: 'Your app keys',
        where: 'Never on the machine. Each outside call goes through the gateway, outside the machine, which adds the key on the way out. The code sends a call to no address but the gateway’s',
    },
    {
        key: 'The setup code',
        where: 'Written on the machine while it has no owner, so only someone who can open the machine itself can read it. The first person to give it becomes the owner. It works once and is then deleted, and ten wrong tries make a new one',
    },
    {
        key: 'Your sign-in',
        where: 'Good for twelve hours at most. Sessions live in the machine’s memory, so a restart signs you out and locks the memory',
    },
    {
        key: 'The model service',
        where: 'Receives what each answer needs: the words being answered and the facts picked for them',
    },
];

const CHECKS: { name: string; does: string }[] = [
    {
        name: 'Rules outside the model',
        does: 'For each kind of act: alone, ask first or never, with a limit per day. The check is plain code the model cannot reach, and only your own screens change a rule. An act no rule covers is asked about, so a new ability is never used before you have seen it once. This stops a message that talks the model into doing more than you allowed.',
    },
    {
        name: 'Mail goes back where it came from',
        does: 'A reply goes to the mail’s own sender and thread, never to an address the model chose. It looks for new mail only while your memory is open, and every draft that answers one is locked with your key. This stops a mail that asks for your words to be sent somewhere else. Gmail is in build: the code is written, the mailbox not yet connected.',
    },
    {
        name: 'A yes after it reads others’ mail',
        does: 'Once the model has read someone else’s mail, no rule lets it act without your yes, and a reply to a mail always waits for one. This stops a mail written to steer it.',
    },
    {
        name: 'Your repositories only',
        does: 'A reply or a new issue on GitHub goes only to a repository on your list. This stops the model, or an issue’s author, pointing it at someone else’s.',
    },
    {
        name: 'Visitors',
        does: 'On the public page a visitor gets only the facts you opened, and no tool but leaving a note. Nothing a visitor says becomes a fact. A visitor is a visitor whatever name they type; someone you invite gets a link of their own. The page is closed until you open it, and messages are limited for each address and for everyone together. This stops a stranger reaching your private memory or making it act.',
    },
    {
        name: 'Names to leave out',
        does: 'You list up to twenty names it must not mention. They are not read in, not learned and not recalled, and anything that carries one waits for your yes. A name counts inside longer ones, because names travel as handles and web addresses. This stops a name you listed reaching its memory, or leaving in its words without you seeing it.',
    },
    {
        name: 'Asking you',
        does: 'On your page, or on Telegram or Slack. Telegram hears only the one chat you paired. Slack and mail get a line and a link, not the words, and there is no approve button where the words cannot be read. This stops a stranger who finds the bot, or a channel’s other readers, from seeing or approving anything. Telegram and Slack are in build: the bot and the workspace are still to connect.',
    },
    {
        name: 'Receipts',
        does: 'Every decision and act is a line carrying the hash of the line before it. A receipt keeps a hash of the words, not the words. This stops a line being changed, removed or moved without it showing.',
    },
];

const LOCKED = [
    'What it knows of you, and every draft that answers a mail, is encrypted with AES-256-GCM under your key',
    'A wrong key opens nothing and changes nothing',
    'A line someone changed or moved will not open',
    'Your talks with it are not written down',
    'When you forget a fact, the rest is written again under a new key',
];

const STILL_TRUST = [
    'Whoever runs the machine, while your memory is unlocked. The key is in the machine’s RAM then, so they could read it. You choose how long it stays open, a week at most',
    'The model service, which receives what each answer needs',
    'The gateway, which holds your app keys and adds them to each call',
    'Google, which holds your mail whatever the replica does, and once Gmail is connected, the service that holds your Google sign-in for it',
    'Anyone with the disk, who can delete the memory or put back an older copy of it, though not read it, change a line or move one',
    'Drafts that do not answer a mail, such as a reply on GitHub, stay readable on the disk until you decide, so they can wait while the memory is locked',
    'Receipts are not signed. A changed line shows, but whoever runs the machine could write all of them again',
    'The model to propose well. Rules and limits contain its mistakes, they do not prevent them',
];

// The vault's parts and their states as the home page's vault panel shows them (components/panels/Vault.tsx). They
// describe the Playdeck app, not the replica, and change together with that panel.
const VAULT_PARTS: Feature[] = [
    {
        name: 'The key to your memory',
        does: 'Made on the app’s server, then locked with a key derived inside the machine, so only the vault can open it. The app’s server can ask the vault to open it when it is needed.',
        state: 'Live',
    },
    { name: 'The replica’s own account key', does: 'It never leaves the vault.', state: 'Live' },
    {
        name: 'What runs inside',
        does: 'Published code on dstack, over a base image pinned by its digest. The packages it installs at start are not pinned by hash yet.',
        state: 'Live',
    },
    {
        name: 'App tokens',
        does: 'Encrypted on the app’s server, with a key the server holds. The vault side of moving them in is written; the server asking it for each call is left.',
        state: 'In build',
    },
    { name: 'Rules, with the signing key', does: 'On the app’s server today. Sealed from us is the goal once they move in.', state: 'In build' },
    {
        name: 'Notice before new code',
        does: 'A check that decides which code may receive the keys, behind a timelock, so the code cannot be swapped without days of public notice.',
        state: 'Designed',
    },
];

export default function Security() {
    return (
        <PageShell
            title={['Security,', 'and what you still have to trust.']}
            lede="Who holds which key for your replica, what each check stops and what you still have to trust. Then the vault on Phala as it stands today, and how to report a flaw."
        >
            <section className="container split" id="keys">
                <div className="split-head">
                    <h2>Who holds which key</h2>
                    <p>None of your app keys are on the replica’s machine, and its memory key is there only while you have it unlocked.</p>
                </div>
                <div>
                    <div className="list">
                        <h3>Where each key sits today</h3>
                        <ul>
                            {WHERE_KEYS.map((row) => (
                                <li key={row.key}>
                                    <b>{row.key}</b>: {row.where}
                                </li>
                            ))}
                        </ul>
                    </div>
                    <p className="split-note">
                        Making a new recovery key is in build. Everything is encrypted again and the old key opens nothing;
                        it is tested on a laptop, not run live yet.
                    </p>
                </div>
            </section>

            <section className="container split" id="checks">
                <div className="split-head">
                    <h2>What each check stops</h2>
                    <p>Plain code outside the model. Nothing the model reads can change it.</p>
                </div>
                <ul className="rows">
                    {CHECKS.map((check) => (
                        <li key={check.name}>
                            <h3>{check.name}</h3>
                            <p>{check.does}</p>
                        </li>
                    ))}
                </ul>
            </section>

            <section className="container split" id="limits">
                <div className="split-head">
                    <h2>What you still trust</h2>
                    <p>Locked, the disk alone gives nothing away. Some things still rest on trust.</p>
                </div>
                <div className="two">
                    <div className="list list--yes">
                        <h3>Locked with your key</h3>
                        <ul>
                            {LOCKED.map((item) => (
                                <li key={item}>{item}</li>
                            ))}
                        </ul>
                    </div>
                    <div className="list list--no">
                        <h3>You still trust</h3>
                        <ul>
                            {STILL_TRUST.map((item) => (
                                <li key={item}>{item}</li>
                            ))}
                        </ul>
                    </div>
                </div>
            </section>

            <section className="container split" id="vault">
                <div className="split-head">
                    <h2>The vault on Phala</h2>
                    <p>
                        It belongs to the Playdeck app, the earlier product. The replica does not use it. The{' '}
                        <Link href="/#vault">home page</Link> shows it part by part.
                    </p>
                </div>
                <div>
                    <div className="prose">
                        <p>
                            The app keeps the key to its memory in a vault that runs in a confidential machine on Phala
                            Cloud. The chip, Intel TDX, keeps the machine’s memory closed to the host it runs on, and the
                            hardware signs which code is inside. The replica’s memory is locked another way: with your own
                            key, made in your browser.
                        </p>
                        <p>
                            To save machine time the vault is off between demos until 8 December. While it is off, nothing
                            sealed in it can be opened.
                        </p>
                        <p>
                            Sealed hardware moves trust. It does not remove it: someone with physical access to the machine
                            can attack it, and the published code can have bugs.
                        </p>
                    </div>
                    <div className="prose--after">
                        <FeatureRows items={VAULT_PARTS} />
                    </div>
                </div>
            </section>

            <section className="container split" id="report">
                <div className="split-head">
                    <h2>Report a flaw</h2>
                </div>
                <div className="prose">
                    <p>
                        Write to <a href="mailto:sahil@playdeck.co?subject=Security%20report">sahil@playdeck.co</a>. Say what you
                        found, how to reproduce it and what it puts at risk. Please give us the chance to fix it before you
                        publish it.
                    </p>
                    <p>
                        What is public today: this website; the first replica’s <a href={REPLICA_URL}>public page</a> and
                        its <a href={DEMO_URL}>demo</a>; the replica’s <a href={CODE_URL}>code on GitHub</a>; and the
                        Playdeck app and its vault at their public addresses. A flaw in the design itself is just as welcome
                        as a flaw in the code.
                    </p>
                </div>
            </section>

            <Closing title={['Read the code', 'that does all of this.']} href={CODE_URL} label="Read the code on GitHub" />
        </PageShell>
    );
}
