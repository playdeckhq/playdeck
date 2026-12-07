import Link from 'next/link';

import { FIRST_AGENT_URL } from '@/lib/agent-body';
import { pageMetadata } from '@/lib/metadata';
import { APP_URL, type Feature } from '@/lib/product';

import { Closing } from '../components/Closing';
import { FeatureRows } from '../components/Features';
import { PageShell } from '../components/PageShell';

export const metadata = pageMetadata({
    title: 'Security at Playdeck: who holds which key, and what you still trust',
    description:
        'Who holds which key for your agent, what each check stops, what you still have to trust, the vault on Phala as it stands today, and how to report a flaw.',
    path: '/security',
});

const WHERE_KEYS: { key: string; where: string }[] = [
    {
        key: 'The key to your memory',
        where: 'Made on our server, then locked with a key derived inside the vault on Phala, so only the vault can open it. Our server holds the secret that asks the vault to open your memory when the agent needs it',
    },
    {
        key: 'The agent’s own account key',
        where: 'Inside the vault. It never leaves it',
    },
    {
        key: 'Your app tokens',
        where: 'Encrypted with AES-256-GCM before they are written to our database, with a key our server holds. That protects a copy of the database, not against whoever runs the server. Moving them into the vault is in build',
    },
    {
        key: 'Your rules, and the key that signs each verdict',
        where: 'On our server today. Moving them into the vault is in build',
    },
    {
        key: 'Your sign-in',
        where: 'Your Concordium wallet signs a message and we check the signature against your account on chain. For a passkey we keep only its public half, which cannot sign in as you. There is no password',
    },
    {
        key: 'The model service',
        where: 'Receives the part of your data each answer needs, and does not use it to train models',
    },
];

const CHECKS: { name: string; does: string }[] = [
    {
        name: 'Rules outside the model',
        does: 'For each kind of act (send mail, post, pay, change your calendar, propose a meeting) you choose: ask me first, or never. The check runs in the server, outside the model, so text hidden in an email cannot change it, and a request a rule turns down is written to your receipts. This stops a message that talks the model into doing more than you allowed.',
    },
    {
        name: 'Needs you',
        does: 'A request that commits you, such as a mail, a post or a meeting, waits for your yes. You can edit a draft before you approve it, a request can be decided only once, and each answer leaves a receipt.',
    },
    {
        name: 'Power follows proof',
        does: 'Sending mail and the open web open only once the agent’s owner has proved a fact on Concordium, such as being an adult. The live agent was refused both until its owner proved a fact on 4 Dec.',
    },
    {
        name: 'Mail in',
        does: 'Mail from senders you listed, with a passing sender check, reaches the agent. Everything else is held for you and never acted on. This stops a stranger’s mail steering it.',
    },
    {
        name: 'The gate',
        does: 'Every caller that signs is checked: a fresh signature, an active registry entry, the key bound to it on Concordium, and a limit on how often one owner may call. Limits are kept per owner, not per key, so making new keys does not help a spammer.',
    },
    {
        name: 'Public card, and Ask my agent',
        does: 'If you switch it on, anyone can ask your agent a question and is answered only from what you chose to share: no tools, no mail, no calendar. Each address may ask ten times in ten minutes. This stops a stranger reaching your private memory or making it act.',
    },
    {
        name: 'Receipts',
        does: 'Each decision of the gate, each answer you give and each act the agent takes outside itself is a receipt carrying the hash of the one before. The newest hash is written to Concordium when the gate starts and every hour while it is awake. This stops a receipt being changed or removed without it showing.',
    },
    {
        name: 'Off switch',
        does: 'One call from your own Concordium account revokes the agent, and every gate turns it away.',
    },
];

const LOCKED = [
    'Each fact your agent remembers is encrypted with AES-256-GCM under a key of your own',
    'That key is locked by the vault on Phala, so the database holds only ciphertext',
    'A fact remembered or forgotten leaves a receipt with its fingerprint, never the fact',
    'The agent’s own account key never leaves the vault',
];

const STILL_TRUST = [
    'Our server, which holds the secret that asks the vault to open your memory when the agent needs it',
    'Our server again for your app tokens, which are encrypted with a key it holds',
    'The search index built from your facts, which is not encrypted',
    'Your rules and the key that signs each verdict, which are on our server today',
    'The model service, which receives the part of your data each answer needs',
    'Google, which holds your mail and calendar whatever the agent does',
    'The packages the vault installs at start, which are not pinned by hash yet, so the published hash covers our code and not all of theirs',
    'The model to propose well. Rules contain its mistakes, they do not prevent them',
];

// The vault's parts and their states as the home page's vault panel shows them (components/panels/Vault.tsx). They
// change together with that panel.
const VAULT_PARTS: Feature[] = [
    {
        name: 'The key to your memory',
        does: 'Made on the app’s server, then locked with a key derived inside the machine, so only the vault can open it. The app’s server can ask the vault to open it when it is needed.',
        state: 'Live',
    },
    { name: 'The agent’s own account key', does: 'It never leaves the vault.', state: 'Live' },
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
            lede="Who holds which key for your agent, what each check stops and what you still have to trust. Then the vault on Phala as it stands today, and how to report a flaw."
        >
            <section className="container split" id="keys">
                <div className="split-head">
                    <h2>Who holds which key</h2>
                    <p>Two keys are sealed in the vault today. The rest are on our server, and each line below says so.</p>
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
                    <p>Some of it is sealed today. Some still rests on trust.</p>
                </div>
                <div className="two">
                    <div className="list list--yes">
                        <h3>Locked today</h3>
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
                        It holds the key to your memory and the agent’s own account key. The{' '}
                        <Link href="/#vault">home page</Link> shows it part by part.
                    </p>
                </div>
                <div>
                    <div className="prose">
                        <p>
                            The app keeps the key to its memory in a vault that runs in a confidential machine on Phala
                            Cloud. The chip, Intel TDX, keeps the machine’s memory closed to the host it runs on, and the
                            hardware signs which code is inside.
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
                        What is public today: this website, the first agent at{' '}
                        <a href={FIRST_AGENT_URL}>alex.playdeck.co</a>, and the Playdeck app and its vault at their public
                        addresses. A flaw in the design itself is just as welcome as a flaw in the code.
                    </p>
                </div>
            </section>

            <Closing title={['See it for yourself,', 'in the app.']} href={APP_URL} label="Open the app" />
        </PageShell>
    );
}
