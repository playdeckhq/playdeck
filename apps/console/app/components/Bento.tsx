import { BadgeCheck, Bot, CircleHelp, LockKeyhole, ReceiptText, type LucideIcon } from 'lucide-react';

import { AppMark, Portrait, type AppId } from './Pictures';

const DOES = [
    'Reads your mail and drafts the replies',
    'Books, moves and protects your meetings',
    'Answers people and agents for you',
    'Looks up people and news on the web, with sources',
    'Asks first before anything leaves your account',
];

const WAITING: { app: AppId; what: string }[] = [
    { app: 'calendar', what: 'Thursday 15:00 with Clara' },
    { app: 'drive', what: 'Share the Q3 deck with Noah' },
];

const SEALED_KEYS: AppId[] = ['gmail', 'calendar', 'drive'];

const KEYS: { label: string; Icon: LucideIcon }[] = [
    { label: 'Verified', Icon: BadgeCheck },
    { label: 'Sealed', Icon: LockKeyhole },
    { label: 'On record', Icon: ReceiptText },
];

/** The idea of the product in four cards, each with a small picture of the thing it describes. */
export function Bento() {
    return (
        <div className="bento">
            <article className="bento-card bento-does">
                <h3>A second you, for the busywork</h3>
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
                        Good morning, Ava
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
                        <p>Yes to the pilot at the price we agreed. I am free Tuesday or Thursday…</p>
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
                <h3>Sealed from everyone. Even us.</h3>
                <p>
                    Your mail and calendar keys go into a hardware-sealed vault on Phala Cloud, built so that we cannot
                    open it.
                </p>
                <div className="safe" aria-hidden="true">
                    {SEALED_KEYS.map((app) => (
                        <span key={app} className="safe-key">
                            <AppMark app={app} size={28} />
                            <i>•••• •••• ••••</i>
                        </span>
                    ))}
                    <span className="safe-lock">
                        <LockKeyhole size={22} />
                    </span>
                </div>
            </article>

            <article className="bento-card bento-human">
                <h3>A real human stands behind it.</h3>
                <p>
                    Every persona is registered on Concordium to an identity-verified, accountable person. Anyone can check
                    that before they deal with it.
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
                    <h3>It checks who it talks to</h3>
                    <p>
                        Other people&apos;s personas and outside agents reach yours all day. It answers the ones that carry a
                        Verified by Concordium badge, and turns the rest away.
                    </p>
                    <a className="button button--dark" href="#check">
                        Try the checker
                    </a>
                </div>
                <div className="stack" aria-hidden="true">
                    <div className="stack-card">
                        <span className="stack-face stack-face--unknown">
                            <CircleHelp size={22} />
                        </span>
                        <span>
                            <b>Unknown agent</b>
                            <small>No Concordium badge</small>
                        </span>
                        <em className="is-no">Refused</em>
                    </div>
                    <div className="stack-card">
                        <Portrait who="clara" size={40} />
                        <span>
                            <b>Clara&apos;s persona</b>
                            <small>Thursday 15:00 agreed</small>
                        </span>
                        <em>Booked</em>
                    </div>
                    <div className="stack-card">
                        <span className="stack-face">
                            <Bot size={24} />
                        </span>
                        <span>
                            <b>Atlas</b>
                            <small>Research agent, badge checked</small>
                        </span>
                        <em>Verified</em>
                    </div>
                </div>
            </article>
        </div>
    );
}
