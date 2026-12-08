import { BadgeCheck, Brain, CircleHelp, Fingerprint, KeyRound, LockKeyhole, Power, ReceiptText, type IconComponent } from '@/app/components/icons';

import { APP_URL } from '../../lib/product';
import { AppMark, Portrait, type AppId } from './Pictures';

const DOES = [
    'Its own page and mail address, under a name you pick',
    'A Linux computer of its own that sleeps when idle',
    'Answers on Telegram, Discord and Slack',
    'Drafts your replies in your own voice',
    'Asks first before anything leaves your account',
];

const WAITING: { app: AppId; what: string }[] = [
    { app: 'github', what: 'Two issues that name you' },
    { app: 'drive', what: 'Share the Q3 deck with Noah' },
];

const VAULT_KEYS: { label: string; Icon: IconComponent }[] = [
    { label: 'Memory key', Icon: Brain },
    { label: 'Account key', Icon: KeyRound },
];

const KEYS: { label: string; Icon: IconComponent }[] = [
    { label: 'Verified owner', Icon: BadgeCheck },
    { label: 'On record', Icon: ReceiptText },
    { label: 'Off switch', Icon: Power },
];

/** The idea of the product in four cards, each with a small picture of the thing it describes. */
export function Bento() {
    return (
        <div className="bento">
            <article className="bento-card bento-does">
                <h3>An agent of your own, on your rules</h3>
                <ul className="bento-list">
                    {DOES.map((line) => (
                        <li key={line}>{line}</li>
                    ))}
                </ul>
                <div className="phone" aria-hidden="true">
                    <div className="phone-bar">
                        <span>9:41</span>
                        <i />
                    </div>
                    <p className="phone-hello">
                        Good morning, Alex
                        <b>3 things need you</b>
                    </p>
                    <div className="phone-card">
                        <div className="phone-who">
                            <Portrait who="emma" size={36} />
                            <span>
                                <b>Reply to Emma Clarke</b>
                                <small>Draft ready</small>
                            </span>
                        </div>
                        <p>Yes to the pilot at the price we agreed. Shall I send the terms…</p>
                        <div className="phone-acts">
                            <em>Approve</em>
                            <i>Edit</i>
                        </div>
                    </div>
                    {WAITING.map((item) => (
                        <div key={item.app} className="phone-row">
                            <AppMark app={item.app} size={34} />
                            <span>
                                <b>{item.what}</b>
                                <small>Needs your OK</small>
                            </span>
                        </div>
                    ))}
                </div>
            </article>

            <article className="bento-card bento-sealed">
                <h3>A vault holds its keys.</h3>
                <p>
                    The key to its memory is locked by a sealed vault on Phala, and its own account key never leaves
                    it. We cannot open the vault.
                </p>
                <div className="safe" aria-hidden="true">
                    {VAULT_KEYS.map(({ label, Icon }) => (
                        <span key={label} className="safe-key">
                            <span className="app-mark" style={{ width: 28, height: 28 }}>
                                <Icon size={16} />
                            </span>
                            <i className="safe-name">{label}</i>
                            <i>•••• ••••</i>
                        </span>
                    ))}
                    <span className="safe-lock">
                        <LockKeyhole size={22} />
                    </span>
                </div>
            </article>

            <article className="bento-card bento-human">
                <h3>A verified person answers for it.</h3>
                <p>
                    You prove who you are once on Concordium and the agent carries that proof. The more you prove, the
                    more it may do, every act leaves a receipt, and one transaction switches it off.
                </p>
                <ul className="keys" aria-hidden="true">
                    {KEYS.map(({ label, Icon }) => (
                        <li key={label}>
                            <span className="key">
                                <Icon size={30} strokeWidth={1.7} />
                            </span>
                            {label}
                        </li>
                    ))}
                </ul>
            </article>

            <article className="bento-card bento-agents">
                <div className="bento-agents-text">
                    <h3>It knows who is asking</h3>
                    <p>
                        You sign in with a passkey. A visitor on its public page hears only the facts you opened, and
                        anything new waits for your yes.
                    </p>
                    <a className="button button--dark" href={APP_URL}>
                        Open the app
                    </a>
                </div>
                <div className="stack" aria-hidden="true">
                    <div className="stack-card">
                        <span className="stack-face stack-face--unknown">
                            <CircleHelp size={22} />
                        </span>
                        <span>
                            <b>A visitor</b>
                            <small>On your public page</small>
                        </span>
                        <em className="is-no">Opened facts only</em>
                    </div>
                    <div className="stack-card">
                        <Portrait who="clara" size={40} />
                        <span>
                            <b>Clara Jensen</b>
                            <small>Asked for your pilot terms</small>
                        </span>
                        <em>Waits for you</em>
                    </div>
                    <div className="stack-card">
                        <span className="stack-face">
                            <Fingerprint size={24} />
                        </span>
                        <span>
                            <b>You</b>
                            <small>Signed in with a passkey</small>
                        </span>
                        <em>Owner</em>
                    </div>
                </div>
            </article>
        </div>
    );
}
