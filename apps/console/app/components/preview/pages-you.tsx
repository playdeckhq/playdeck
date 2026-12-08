'use client';

import { useState } from 'react';

import {
    Bot,
    CalendarClock,
    CalendarPlus,
    Coins,
    Database,
    Folder,
    Globe,
    Info,
    Link2,
    Mail,
    MailCheck,
    Megaphone,
    Pause,
    Play,
    ReceiptText,
    Search,
    Share2,
    SquareTerminal,
    UserRound,
    Wallet,
    type IconComponent,
} from '@/app/components/icons';

import {
    CONNECTED_APPS,
    OTHER_APPS,
    OWNER,
    RECEIPTS,
    RECEIPT_KINDS,
    shortHash,
    type Receipt,
    type ReceiptKind,
    type ToneName,
} from './data';
import {
    AppTile,
    Btn,
    Decision,
    Face,
    Heading,
    InTheApp,
    LinkBtn,
    PageHead,
    Panel,
    Pill,
    Seg,
    Switch,
    Tick,
    ToneTile,
    useUi,
    type PillTone,
    type Ui,
} from './ui';

const BOOK_SECTIONS = [
    { title: 'What I am working on', text: 'A booking tool for small design studios. The pilot with Lumen Studio starts in January.' },
    { title: 'Who I would like to meet', text: 'Owners of studios with three to ten people. Not agencies.' },
    { title: 'What I am avoiding right now', text: 'Sales calls, and anything booked before 11:00.' },
];

const STARTER_LINES = [
    { id: 'line-short', text: 'Keep my replies short and plain.' },
    { id: 'line-afternoon', text: 'Offer afternoons first.' },
    { id: 'line-phone', text: 'Never share my phone number.' },
];

const RULE_MODES = {
    ask: 'Ask me first',
    alone: 'Do it alone',
    never: 'Never',
};

type RuleMode = keyof typeof RULE_MODES;

// The same five kinds of act, and the same choices for each, as the app's Rules page.
const ABILITIES: { id: string; icon: IconComponent; name: string; does: string; modes: RuleMode[]; startsOn: RuleMode }[] = [
    { id: 'mail', icon: Mail, name: 'Send mail', does: 'Send an email from your address.', modes: ['ask', 'never'], startsOn: 'ask' },
    { id: 'payments', icon: Coins, name: 'Pay another agent', does: 'Pay for something another agent sells, inside your limit.', modes: ['ask', 'never'], startsOn: 'ask' },
    { id: 'posts', icon: Megaphone, name: 'Post or message on social apps', does: 'Post, or send a direct message, on X or LinkedIn.', modes: ['ask', 'never'], startsOn: 'never' },
    { id: 'calendar', icon: CalendarPlus, name: 'Change your calendar', does: 'Add an event to your calendar, or remove one.', modes: ['ask', 'never'], startsOn: 'ask' },
    { id: 'meetings', icon: CalendarClock, name: 'Propose a meeting', does: 'Offer someone a time in your name. They still have to accept.', modes: ['ask', 'alone', 'never'], startsOn: 'alone' },
];

/** The second half of the playbook: what the agent does when another agent asks it to act. */
function RulesView() {
    const ui = useUi();
    return (
        <Panel title="Rules" note="What your agent does when someone else’s agent asks it to act for you. These are checked outside the model, so nothing written in an email can change them.">
            <ul className="ap-rows ap-rows--white">
                {ABILITIES.map((ability) => {
                    const current = ui.picks[`rule-${ability.id}`] ?? ability.startsOn;
                    return (
                        <li key={ability.id}>
                            <ToneTile tone="teal" icon={ability.icon} size={32} />
                            <span className="ap-row-words">
                                <b>{ability.name}</b>
                                <small>{ability.does}</small>
                            </span>
                            <span className="ap-seg">
                                {ability.modes.map((mode) => (
                                    <button
                                        key={mode}
                                        type="button"
                                        className={mode === current ? 'is-on' : undefined}
                                        aria-pressed={mode === current}
                                        onClick={() => ui.pick(`rule-${ability.id}`, mode)}
                                    >
                                        {RULE_MODES[mode]}
                                    </button>
                                ))}
                            </span>
                        </li>
                    );
                })}
            </ul>
            <p className="ap-strip">
                <ReceiptText size={15} />
                Every change here, and every request a rule turns down, is written to your receipts.
            </p>
        </Panel>
    );
}

export function PlaybookPage() {
    const ui = useUi();
    const view = ui.picks.book ?? 'words';
    const added = STARTER_LINES.filter((line) => ui.flags[line.id] === true);

    return (
        <>
            <PageHead page="playbook">
                <Seg
                    group="book"
                    options={[
                        { value: 'words', label: 'In your words' },
                        { value: 'rules', label: 'Rules' },
                    ]}
                />
                <Btn kind="main" onPress={() => ui.tell('Saved in this preview only')}>
                    Save
                </Btn>
            </PageHead>
            {view === 'rules' ? (
                <RulesView />
            ) : (
                <div className="ap-split ap-split--wide">
                    <Panel title="Your playbook">
                        <div className="ap-white ap-doc">
                            {BOOK_SECTIONS.map((section) => (
                                <div key={section.title}>
                                    <h5>{section.title}</h5>
                                    <p>{section.text}</p>
                                </div>
                            ))}
                            <div>
                                <h5>Anything else my agent should know</h5>
                                <Tick id="todo-dana">Follow up with Dana about the launch plan</Tick>
                                {added.map((line) => (
                                    <p key={line.id}>{line.text}</p>
                                ))}
                            </div>
                        </div>
                    </Panel>
                    <aside className="ap-col">
                        <Panel title="Lines to start from" note="Press one to add it to your playbook.">
                            <ul className="ap-rows ap-rows--white">
                                {STARTER_LINES.map((line) => (
                                    <li key={line.id}>
                                        <span className="ap-row-words">
                                            <b>{line.text}</b>
                                        </span>
                                        <Btn onPress={() => ui.flip(line.id)}>{ui.flags[line.id] === true ? 'Remove' : 'Add'}</Btn>
                                    </li>
                                ))}
                            </ul>
                            <p className="ap-panel-note">
                                For what it may never do alone, <LinkBtn onPress={() => ui.pick('book', 'rules')}>set a rule</LinkBtn>.
                            </p>
                        </Panel>
                    </aside>
                </div>
            )}
        </>
    );
}

export function VaultPage() {
    const ui = useUi();
    const connected = CONNECTED_APPS.filter((entry) => ui.flags[`off-${entry.app}`] !== true);
    const dropped = CONNECTED_APPS.filter((entry) => ui.flags[`off-${entry.app}`] === true);

    return (
        <>
            <PageHead page="vault" />
            <div className="ap-split ap-split--wide">
                <div className="ap-col">
                    <p className="ap-strip ap-strip--wait">
                        <Info size={15} />
                        <b>Not sealed yet.</b> Your keys are encrypted on our server, and not yet sealed by the vault.
                        <a href="/security">How it works</a>
                    </p>
                    <section className="ap-sec">
                        <Heading count={connected.length}>Connected</Heading>
                        <ul className="ap-grid ap-grid--3">
                            {connected.map((entry) => (
                                <li key={entry.app} className="ap-panel ap-appcard">
                                    <AppTile app={entry.app} size={36} />
                                    <b>{entry.name}</b>
                                    <Pill tone="ok">Connected</Pill>
                                    <small>{entry.reach}</small>
                                    <Btn
                                        onPress={() => {
                                            ui.flip(`off-${entry.app}`);
                                            ui.tell(`${entry.name} disconnected`);
                                        }}
                                    >
                                        Disconnect
                                    </Btn>
                                </li>
                            ))}
                        </ul>
                        {connected.length === 0 ? <p className="ap-panel-note">No app is connected. Your agent can reach nothing of yours.</p> : null}
                    </section>
                    <section className="ap-sec">
                        <Heading count={OTHER_APPS.length + dropped.length}>Not connected</Heading>
                        <ul className="ap-grid ap-grid--5">
                            {dropped.map((entry) => (
                                <li key={entry.app} className="ap-panel ap-appcard ap-appcard--small">
                                    <AppTile app={entry.app} size={32} />
                                    <b>{entry.name}</b>
                                    <Btn onPress={() => ui.flip(`off-${entry.app}`)}>Connect</Btn>
                                </li>
                            ))}
                            {OTHER_APPS.map((entry) => (
                                <li key={entry.app} className="ap-panel ap-appcard ap-appcard--small">
                                    <AppTile app={entry.app} size={32} />
                                    <b>{entry.name}</b>
                                    <Btn onPress={() => ui.tell(`${entry.name} asks you to sign in, in the app.`)}>Connect</Btn>
                                </li>
                            ))}
                        </ul>
                    </section>
                </div>
                <aside className="ap-col">
                    <Panel title="Proof">
                        <dl className="ap-facts ap-facts--white">
                            <div>
                                <dt>Owner on Concordium</dt>
                                <dd className="ap-mono">{OWNER.account}</dd>
                            </div>
                            <div>
                                <dt>Agent number</dt>
                                <dd className="ap-mono">{OWNER.agentNumber}</dd>
                            </div>
                            <div>
                                <dt>Sealed vault</dt>
                                <dd>Not sealed yet</dd>
                            </div>
                            <div>
                                <dt>Memory</dt>
                                <dd>42 facts, encrypted</dd>
                            </div>
                            <div>
                                <dt>Receipts</dt>
                                <dd>
                                    <LinkBtn onPress={() => ui.open('receipts')}>{RECEIPTS.length + ui.order.length} written</LinkBtn>
                                </dd>
                            </div>
                        </dl>
                    </Panel>
                </aside>
            </div>
        </>
    );
}

// Amounts are kept in hundredths, so 0.02 + 1.60 is 1.62 and not a fraction with a long tail.
const SPEND_WAITING = 2;
const LISBON_LEFT = 340;
const LISBON_LIMIT = 500;
const PAID_THIS_WEEK = 160;

function amount(hundredths: number): string {
    return (hundredths / 100).toFixed(2);
}

function ccd(hundredths: number): string {
    return `${amount(hundredths)} CCD`;
}

interface Budget {
    id: string;
    name: string;
    left: string;
    /** How much of the budget is spent, from 0 to 1. */
    used: number;
    ends: string;
    asks: string;
    pays: string;
    coin: string;
    startsPaused: boolean;
}

function BudgetCard({ budget }: { budget: Budget }) {
    const ui = useUi();
    const paused = (ui.flags[`pause-${budget.id}`] === true) !== budget.startsPaused;
    return (
        <li className="ap-panel ap-budget">
            <h5>
                {budget.name}
                {paused ? <Pill>Paused</Pill> : null}
            </h5>
            <p>{budget.left}</p>
            <i className="ap-meter">
                <i style={{ width: `${Math.round(budget.used * 100)}%` }} />
            </i>
            <dl>
                <div>
                    <dt>Ends</dt>
                    <dd>{budget.ends}</dd>
                </div>
                <div>
                    <dt>Pays</dt>
                    <dd>{budget.pays}</dd>
                </div>
                <div>
                    <dt>Asks you</dt>
                    <dd>{budget.asks}</dd>
                </div>
                <div>
                    <dt>Pays in</dt>
                    <dd>{budget.coin}</dd>
                </div>
            </dl>
            <Decision id={`revoke-${budget.id}`}>
                <Btn onPress={() => ui.flip(`pause-${budget.id}`)}>
                    {paused ? <Play size={13} /> : <Pause size={13} />}
                    {paused ? 'Resume' : 'Pause'}
                </Btn>
                <Btn kind="danger" onPress={() => ui.decide(`revoke-${budget.id}`, `Budget “${budget.name}” revoked`, false)}>
                    Revoke
                </Btn>
            </Decision>
        </li>
    );
}

export function SpendingPage() {
    const ui = useUi();
    const spend = ui.done['spend-weather'];
    const paid = spend?.ok === true;
    const lisbonLeft = LISBON_LEFT - (paid ? SPEND_WAITING : 0);
    const budgets: Budget[] = [
        {
            id: 'lisbon',
            name: 'Planning the Lisbon trip',
            left: `${amount(lisbonLeft)} of ${ccd(LISBON_LIMIT)} left`,
            used: 1 - lisbonLeft / LISBON_LIMIT,
            ends: '20 December',
            asks: 'Every spend',
            pays: 'Agents with a verified owner',
            coin: 'CCD',
            startsPaused: false,
        },
        { id: 'research', name: 'Market research', left: '8.00 of 10.00 EUDemo left', used: 0.2, ends: '5 January', asks: 'Above 0.50', pays: 'Any seller', coin: 'EUDemo', startsPaused: true },
    ];
    const spends: { time: string; amount: number; to: string; state: string; tone: PillTone }[] = [
        { time: 'Today 09:05', amount: SPEND_WAITING, to: 'weather.example', state: spend === undefined ? 'Needs you' : paid ? 'Paid' : 'Declined', tone: spend === undefined ? 'wait' : paid ? 'ok' : 'quiet' },
        { time: 'Yesterday 18:05', amount: 40, to: 'flights.example', state: 'Paid', tone: 'ok' },
        { time: 'Yesterday 12:10', amount: 120, to: 'hotels.example', state: 'Paid', tone: 'ok' },
    ];

    return (
        <>
            <PageHead page="spending">
                <Pill tone="wait">Test network only. Not real money.</Pill>
            </PageHead>
            <div className="ap-bar">
                <p className="ap-strip">
                    <Info size={15} />
                    Your agent spends only inside budgets you set. Each spend shows the price and waits for your tap.
                </p>
                <Btn kind="main" onPress={() => ui.tell('A new budget is made in the app.')}>
                    New budget
                </Btn>
            </div>
            <section className="ap-sec">
                <Heading count={spend === undefined ? 1 : 0}>Needs you</Heading>
                <div className="ap-item">
                    <b className="ap-amount">{ccd(SPEND_WAITING)}</b>
                    <span className="ap-row-words">
                        <b>
                            to weather.example
                            <Pill>Lisbon trip</Pill>
                        </b>
                        <small>For one forecast, asked for by your agent while planning the trip.</small>
                    </span>
                    <Decision id="spend-weather">
                        <Btn onPress={() => ui.decide('spend-weather', `Declined ${ccd(SPEND_WAITING)} to weather.example`, false)}>Decline</Btn>
                        <Btn kind="main" onPress={() => ui.decide('spend-weather', `Paid ${ccd(SPEND_WAITING)} to weather.example`)}>
                            Approve
                        </Btn>
                    </Decision>
                </div>
            </section>
            <section className="ap-sec">
                <Heading count={budgets.length}>Budgets</Heading>
                <ul className="ap-grid ap-grid--2">
                    {budgets.map((budget) => (
                        <BudgetCard key={budget.id} budget={budget} />
                    ))}
                </ul>
            </section>
            <section className="ap-sec">
                <div className="ap-sec-head">
                    <Heading>Spends</Heading>
                    <small>Paid in the last seven days: {ccd(PAID_THIS_WEEK + (paid ? SPEND_WAITING : 0))}</small>
                </div>
                <ul className="ap-panel ap-table">
                    {spends.map((row) => (
                        <li key={row.to} className="ap-white">
                            <time>{row.time}</time>
                            <b>{ccd(row.amount)}</b>
                            <span>{row.to}</span>
                            <span>Lisbon trip</span>
                            <Pill tone={row.tone}>{row.state}</Pill>
                        </li>
                    ))}
                </ul>
            </section>
        </>
    );
}

const AGENT_TABS = [
    { value: 'agent', label: 'Your agent' },
    { value: 'desktop', label: 'Desktop' },
    { value: 'computer', label: 'Computer' },
    { value: 'mail', label: 'Mail' },
    { value: 'schedules', label: 'Schedules' },
    { value: 'browser', label: 'Browser' },
    { value: 'channels', label: 'Channels' },
];

/** What each tab the preview does not rebuild holds in the app. */
const AGENT_TAB_NOTES: Record<string, string> = {
    computer: 'The commands your agent ran on its own computer, and what each one printed.',
    mail: 'The mail that reached your agent’s own address, and what it did with each one.',
    schedules: 'The tasks your agent runs on a timetable.',
    browser: 'Your agent’s own browser, which you can take over to sign in.',
    channels: 'The chat channels where people can reach your agent.',
};

const AGENT_HAS: { name: string; line: string; icon: IconComponent; tone: ToneName }[] = [
    { name: 'Name and page', line: 'A public page that shows who stands behind it.', icon: UserRound, tone: 'violet' },
    { name: 'Mail in', line: 'Mail from known senders reaches it.', icon: Mail, tone: 'blue' },
    { name: 'Computer', line: 'Its own Linux machine. Sleeps when idle.', icon: SquareTerminal, tone: 'green' },
    { name: 'Schedules', line: 'Tasks run on time, even while it sleeps.', icon: CalendarClock, tone: 'violet' },
    { name: 'Channels', line: 'The chat apps you connect it to.', icon: Share2, tone: 'blue' },
    { name: 'Memory', line: 'Read, correct and delete what it learned.', icon: Database, tone: 'amber' },
];

const AGENT_NEEDS_FACT: { name: string; line: string; icon: IconComponent; tone: ToneName }[] = [
    { name: 'Mail out', line: 'Only mail you approved, one at a time.', icon: MailCheck, tone: 'blue' },
    { name: 'Open web and browser', line: 'Its own browser. You take over to sign in.', icon: Globe, tone: 'violet' },
    { name: 'Wallet and budget', line: 'Its own Concordium account, with a limit you set.', icon: Wallet, tone: 'green' },
];

function AgentHasRows({ rows }: { rows: typeof AGENT_HAS }) {
    return (
        <ul className="ap-rows ap-rows--white">
            {rows.map((row) => (
                <li key={row.name}>
                    <ToneTile tone={row.tone} icon={row.icon} size={32} />
                    <span className="ap-row-words">
                        <b>{row.name}</b>
                        <small>{row.line}</small>
                    </span>
                    <Pill>Proved</Pill>
                </li>
            ))}
        </ul>
    );
}

/** The agent's own desktop, drawn small: two windows it has open and its dock. Nothing in it can be pressed. */
function AgentDesktop() {
    return (
        <div className="ap-desk" aria-label="A picture of the agent’s desktop">
            <p className="ap-desk-bar">
                <b>{OWNER.agent}</b>
                <span>Files</span>
                <span>Terminal</span>
                <span>Mail</span>
                <i>Mon 7 Dec 09:14</i>
            </p>
            <div className="ap-win ap-win--term">
                <p className="ap-win-bar">Terminal</p>
                <pre>
                    {'$ ls reports\noverview.pdf  pilot-numbers.csv\n$ python summarise.py pilot-numbers.csv\nRead 212 rows.\nWrote summary.md, 42 lines.\n$ '}
                </pre>
            </div>
            <div className="ap-win ap-win--mail">
                <p className="ap-win-bar">Mail</p>
                <ul>
                    <li>
                        <b>Clara Jensen</b>
                        <span>Pilot review on Thursday</span>
                    </li>
                    <li>
                        <b>Dana</b>
                        <span>Can we settle the launch date?</span>
                    </li>
                    <li>
                        <b>Lumen Studio</b>
                        <span>Thanks for the overview</span>
                    </li>
                </ul>
            </div>
            <p className="ap-dock">
                <ToneTile tone="blue" icon={Folder} size={32} />
                <ToneTile tone="slate" icon={SquareTerminal} size={32} />
                <ToneTile tone="pink" icon={Mail} size={32} />
                <ToneTile tone="teal" icon={Globe} size={32} />
            </p>
        </div>
    );
}

export function YourAgentPage() {
    const ui = useUi();
    const tab = ui.picks.agent ?? 'agent';
    const stopped = ui.flags['agent-stopped'] === true;
    const note = AGENT_TAB_NOTES[tab];

    return (
        <>
            <PageHead page="agent" />
            <Seg group="agent" wide options={AGENT_TABS} />
            {tab === 'agent' ? (
                <div className="ap-split ap-split--even">
                    <Panel title="Your agent" note="Your agent has its own computer, where it runs commands for you. You can stop it at any time.">
                        <div className="ap-white ap-agentcard">
                            <span className="ap-orb ap-orb--still">
                                <Bot size={22} />
                            </span>
                            <span className="ap-row-words">
                                <b className="ap-agentname">{OWNER.agent}</b>
                                <small>{OWNER.page}</small>
                                <small className="ap-ok">Verified owner, test network</small>
                            </span>
                            <Pill tone={stopped ? 'quiet' : 'plain'}>{stopped ? 'Stopped' : 'Active'}</Pill>
                        </div>
                        <div className="ap-grid ap-grid--2">
                            <div className="ap-white ap-mini">
                                <h5>Computer time today</h5>
                                <p>
                                    <b>45 sec</b> of 30 min used
                                </p>
                                <i className="ap-meter">
                                    <i style={{ width: '3%' }} />
                                </i>
                                <small>Renews at midnight</small>
                            </div>
                            <div className="ap-white ap-mini">
                                <h5>{stopped ? 'Stopped' : 'Stop now'}</h5>
                                <small>Stops your agent at once. Commands that are running end, and it starts nothing new until you press Resume.</small>
                                <Btn
                                    onPress={() => {
                                        ui.flip('agent-stopped');
                                        ui.tell(stopped ? 'Your agent is running again' : 'Your agent is stopped');
                                    }}
                                >
                                    {stopped ? 'Resume' : 'Stop now'}
                                </Btn>
                            </div>
                        </div>
                    </Panel>
                    <Panel title="What it has">
                        <AgentHasRows rows={AGENT_HAS} />
                        <p className="ap-label">Also needs a proved fact</p>
                        <AgentHasRows rows={AGENT_NEEDS_FACT} />
                    </Panel>
                </div>
            ) : null}
            {tab === 'desktop' ? <AgentDesktop /> : null}
            {note === undefined ? null : <InTheApp what={note} />}
        </>
    );
}

const RECEIPT_TONES: Record<ReceiptKind, PillTone> = { you: 'plain', rules: 'quiet', turned: 'stop' };

/** The record as the page lists it: what the visitor just decided, on top of the two days the preview starts with. */
function allReceipts(ui: Ui): (Receipt & { group: string })[] {
    const mine = [...ui.order].reverse().map((id) => ({
        id,
        day: 'Today' as const,
        time: 'Now',
        app: null,
        text: ui.done[id]?.text ?? '',
        kind: 'you' as const,
        why: 'You decided this in the preview.',
        group: 'Just now',
    }));
    return [...mine, ...RECEIPTS.map((row) => ({ ...row, group: row.day }))];
}

export function ReceiptsPage() {
    const ui = useUi();
    const [query, setQuery] = useState('');
    const wanted = query.trim().toLowerCase();
    const filter = ui.picks['receipt-kind'] ?? 'all';
    const all = allReceipts(ui);
    const listed = all.filter((row) => (filter === 'all' || row.kind === filter) && row.text.toLowerCase().includes(wanted));
    const chosen = all.find((row) => row.id === ui.picks.receipt) ?? listed[0];
    const groups = [...new Set(listed.map((row) => row.group))];
    const countOf = (kind: ReceiptKind): number => all.filter((row) => row.kind === kind).length;

    return (
        <>
            <PageHead page="receipts">
                <Btn onPress={() => ui.tell('The export is made in the app.')}>Export record</Btn>
            </PageHead>
            <div className="ap-bar">
                <label className="ap-field">
                    <Search size={14} />
                    <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search receipts" aria-label="Search receipts" maxLength={40} />
                </label>
                <Seg
                    group="receipt-kind"
                    options={[
                        { value: 'all', label: 'All', count: all.length },
                        { value: 'you', label: RECEIPT_KINDS.you, count: countOf('you') },
                        { value: 'rules', label: RECEIPT_KINDS.rules, count: countOf('rules') },
                        { value: 'turned', label: RECEIPT_KINDS.turned, count: countOf('turned') },
                    ]}
                />
            </div>
            <div className="ap-split ap-split--wide">
                <div className="ap-col">
                    {groups.map((group) => (
                        <section key={group} className="ap-sec">
                            <p className="ap-label">{group}</p>
                            <ul className="ap-panel ap-table ap-table--receipts">
                                {listed
                                    .filter((row) => row.group === group)
                                    .map((row) => (
                                        <li key={row.id}>
                                            <button
                                                type="button"
                                                className={row.id === chosen?.id ? 'ap-white is-on' : 'ap-white'}
                                                aria-pressed={row.id === chosen?.id}
                                                onClick={() => ui.pick('receipt', row.id)}
                                            >
                                                <time>{row.time}</time>
                                                {row.app === null ? <ToneTile tone="violet" icon={ReceiptText} size={28} /> : <AppTile app={row.app} size={28} />}
                                                <span>{row.text}</span>
                                                <Pill tone={RECEIPT_TONES[row.kind]}>{RECEIPT_KINDS[row.kind]}</Pill>
                                                <code>{shortHash(row.id)}</code>
                                            </button>
                                        </li>
                                    ))}
                            </ul>
                        </section>
                    ))}
                    {listed.length === 0 ? <p className="ap-panel-note">No receipt matches.</p> : null}
                </div>
                <aside className="ap-col">
                    {chosen === undefined ? null : (
                        <Panel title="Receipt">
                            <p className="ap-receipt-text">{chosen.text}</p>
                            <dl className="ap-facts ap-facts--white">
                                <div>
                                    <dt>When</dt>
                                    <dd>
                                        {chosen.day}, {chosen.time.toLowerCase()}
                                    </dd>
                                </div>
                                <div>
                                    <dt>Decided by</dt>
                                    <dd>{RECEIPT_KINDS[chosen.kind]}</dd>
                                </div>
                                <div>
                                    <dt>Hash</dt>
                                    <dd className="ap-mono">{shortHash(chosen.id)}</dd>
                                </div>
                            </dl>
                            <p className="ap-panel-note">{chosen.why}</p>
                            <Btn onPress={() => ui.tell('In the app this compares the receipt with the chain. Nothing is checked here.')}>Check on chain</Btn>
                        </Panel>
                    )}
                </aside>
            </div>
        </>
    );
}

type LearnedKind = 'lesson' | 'fact' | 'correction' | 'draft';

// One dot is one thing learned that day. The legend under the strip is counted from these, so the two always agree.
const WEEK: { day: string; dots: LearnedKind[] }[] = [
    { day: 'Tue 1', dots: ['lesson', 'fact'] },
    { day: 'Wed 2', dots: ['lesson', 'fact', 'correction'] },
    { day: 'Thu 3', dots: ['draft'] },
    { day: 'Fri 4', dots: ['fact', 'draft'] },
    { day: 'Sat 5', dots: ['lesson'] },
    { day: 'Sun 6', dots: ['fact', 'draft'] },
    { day: 'Today 7', dots: ['draft', 'draft'] },
];

const LEARNED_LEGEND: { kind: LearnedKind; one: string; many: string }[] = [
    { kind: 'lesson', one: 'new lesson', many: 'new lessons' },
    { kind: 'fact', one: 'new fact', many: 'new facts' },
    { kind: 'correction', one: 'correction', many: 'corrections' },
    { kind: 'draft', one: 'draft you edited', many: 'drafts you edited' },
];

const LESSONS = [
    { id: 'lesson-point', text: 'You open mails with the point, not a greeting.', state: 'New', seen: 'Seen in 3 of your edits, learned 5 December', edit: '“Hi Dana, hope you are well. Thursday works.” became “Thursday works.”' },
    { id: 'lesson-name', text: 'You sign off with your first name only.', state: 'Kept', seen: 'Seen in 4 of your edits, learned 2 December', edit: '“Best regards, Alex Morgan” became “Alex”.' },
];

const FACTS = [
    { id: 'fact-tool', text: 'You are building a booking tool for small design studios.', quote: '“I am building a booking tool for small design studios.”', from: 'You said it in chat, 6 December' },
    { id: 'fact-afternoon', text: 'You prefer meetings in the afternoon.', quote: '“Offer afternoons first.”', from: 'You added this, 4 December' },
];

export function LearnedPage() {
    const ui = useUi();
    const countOf = (kind: LearnedKind): number => WEEK.flatMap((entry) => entry.dots).filter((dot) => dot === kind).length;

    return (
        <>
            <PageHead page="learned" />
            <div className="ap-split ap-split--wide">
                <div className="ap-col">
                    <Panel title="What I learned from you this week" note="1 December to 7 December. Every lesson and fact is encrypted, and yours to keep, correct or remove.">
                        <ul className="ap-week">
                            {WEEK.map((entry, position) => (
                                <li key={entry.day} className={position === WEEK.length - 1 ? 'ap-white is-on' : 'ap-white'}>
                                    <span>{entry.day}</span>
                                    <span className="ap-dots">
                                        {entry.dots.map((dot, index) => (
                                            <i key={index} className={`ap-dot ap-dot--${dot}`} />
                                        ))}
                                    </span>
                                </li>
                            ))}
                        </ul>
                        <ul className="ap-legend">
                            {LEARNED_LEGEND.map((entry) => (
                                <li key={entry.kind}>
                                    <i className={`ap-dot ap-dot--${entry.kind}`} />
                                    {countOf(entry.kind)} {countOf(entry.kind) === 1 ? entry.one : entry.many}
                                </li>
                            ))}
                        </ul>
                    </Panel>
                    <Panel title="How you write" note="Taken from the edits you made to my drafts before approving them.">
                        <ul className="ap-rows ap-rows--white">
                            {LESSONS.map((lesson) => (
                                <li key={lesson.id}>
                                    <span className="ap-row-words">
                                        <b>
                                            {lesson.text}
                                            <Pill>{ui.done[lesson.id]?.ok === true ? 'Kept' : lesson.state}</Pill>
                                        </b>
                                        <small>
                                            {lesson.seen}. <LinkBtn onPress={() => ui.flip(`show-${lesson.id}`)}>{ui.flags[`show-${lesson.id}`] === true ? 'Hide the edit' : 'Show the edit'}</LinkBtn>
                                        </small>
                                        {ui.flags[`show-${lesson.id}`] === true ? <small className="ap-quote">{lesson.edit}</small> : null}
                                    </span>
                                    <Decision id={lesson.id}>
                                        <Btn onPress={() => ui.decide(lesson.id, 'Lesson removed', false)}>Remove</Btn>
                                        <Btn kind="main" onPress={() => ui.decide(lesson.id, 'Lesson kept')}>
                                            Keep
                                        </Btn>
                                    </Decision>
                                </li>
                            ))}
                        </ul>
                    </Panel>
                    <Panel title="What I know about you" note="New this week, each with the words it came from.">
                        <ul className="ap-rows ap-rows--white">
                            {FACTS.map((fact) => (
                                <li key={fact.id}>
                                    <span className="ap-row-words">
                                        <b>{fact.text}</b>
                                        <small className="ap-quote">{fact.quote}</small>
                                        <small>{fact.from}</small>
                                    </span>
                                    <Decision id={fact.id}>
                                        <Btn onPress={() => ui.tell('In the app you rewrite the fact in your own words.')}>Correct</Btn>
                                        <Btn onPress={() => ui.decide(fact.id, 'Fact forgotten', false)}>Forget</Btn>
                                    </Decision>
                                </li>
                            ))}
                        </ul>
                    </Panel>
                </div>
                <aside className="ap-col">
                    <Panel title="Who can open this">
                        <p className="ap-receipt-text">Encrypted on our server</p>
                        <i className="ap-meter">
                            <i style={{ width: '0%' }} />
                        </i>
                        <p className="ap-panel-note">0 of 42 facts sealed by the vault, 42 still on this server’s key.</p>
                        <p className="ap-panel-note">Your facts are encrypted, but are not yet sealed by the vault. Its proof is checked again each time it comes up.</p>
                        <Btn onPress={() => ui.tell('Checked again: not sealed yet')}>Check again</Btn>
                    </Panel>
                </aside>
            </div>
        </>
    );
}

const SETTINGS_TABS = [
    { value: 'you', label: 'You' },
    { value: 'owner', label: 'Verified owner' },
    { value: 'agent-id', label: 'Agent ID' },
    { value: 'memory', label: 'Memory' },
    { value: 'ask', label: 'Ask my agent' },
    { value: 'agents', label: 'Other agents' },
    { value: 'gates', label: 'Gates' },
    { value: 'tools', label: 'Outside tools' },
    { value: 'briefs', label: 'Briefs' },
    { value: 'data', label: 'Your data' },
    { value: 'pages', label: 'Published pages' },
    { value: 'apps', label: 'Other AI apps' },
];

const CARD_FIELDS: { id: string; label: string; startsAs: string }[] = [
    { id: 'name', label: 'Name', startsAs: OWNER.name },
    { id: 'title', label: 'Title', startsAs: OWNER.title },
    { id: 'company', label: 'Company', startsAs: OWNER.company },
    { id: 'place', label: 'Location', startsAs: OWNER.place },
];
const BIO_LIMIT = 220;

const VISITOR_SWITCHES = [
    { id: 'hide-bio', label: 'See your title and bio', startsOff: false },
    { id: 'no-talk', label: 'Start a conversation with your agent', startsOff: false },
    { id: 'allow-call', label: 'Ask your agent for a call', startsOff: true },
];

export function SettingsPage() {
    const ui = useUi();
    const tab = ui.picks.settings ?? 'you';
    const valueOf = (id: string, startsAs: string): string => ui.picks[`card-${id}`] ?? startsAs;
    const bio = valueOf('bio', OWNER.bio);
    const showsBio = ui.flags['hide-bio'] !== true;
    const takesTalk = ui.flags['no-talk'] !== true;
    const noLink = (): void => ui.tell('Alex is made up, so this card has no link to share.');

    return (
        <>
            <PageHead page="settings" />
            <Seg group="settings" wide options={SETTINGS_TABS} />
            {tab === 'you' ? (
                <>
                    <div className="ap-item">
                        <ToneTile tone="violet" icon={Link2} size={32} />
                        <b className="ap-linkbar-url">{OWNER.card}</b>
                        <div className="ap-acts">
                            <Btn onPress={noLink}>Copy link</Btn>
                            <Btn onPress={noLink}>Show QR</Btn>
                            <Btn onPress={noLink}>Share card</Btn>
                        </div>
                    </div>
                    <div className="ap-split ap-split--even">
                        <Panel title="About you">
                            <div className="ap-form">
                                {CARD_FIELDS.map((field) => (
                                    <label key={field.id}>
                                        {field.label}
                                        <input value={valueOf(field.id, field.startsAs)} onChange={(event) => ui.pick(`card-${field.id}`, event.target.value)} maxLength={40} />
                                    </label>
                                ))}
                                <label className="ap-form-wide">
                                    Bio
                                    <textarea value={bio} onChange={(event) => ui.pick('card-bio', event.target.value)} maxLength={BIO_LIMIT} rows={2} />
                                    <small>
                                        {bio.length} / {BIO_LIMIT}
                                    </small>
                                </label>
                            </div>
                            <h4 className="ap-h">What visitors can do</h4>
                            <p className="ap-panel-note">This is for people who open your card or scan its code.</p>
                            <ul className="ap-rows ap-rows--white">
                                {VISITOR_SWITCHES.map((item) => (
                                    <li key={item.id}>
                                        <span className="ap-row-words">
                                            <b>{item.label}</b>
                                        </span>
                                        <Switch id={item.id} label={item.label} startsOff={item.startsOff} />
                                    </li>
                                ))}
                            </ul>
                        </Panel>
                        <Panel title="Preview">
                            <div className="ap-white ap-idcard">
                                <Face who="alex" size={40} />
                                <b className="ap-agentname">{valueOf('name', OWNER.name)}</b>
                                {showsBio ? (
                                    <>
                                        <span>
                                            {valueOf('title', OWNER.title)}, {valueOf('company', OWNER.company)}
                                        </span>
                                        <span>{valueOf('place', OWNER.place)}</span>
                                        <p>{bio}</p>
                                    </>
                                ) : null}
                                <Pill tone="ok">Verified owner</Pill>
                                {takesTalk ? (
                                    <Btn kind="main" onPress={() => ui.tell('A visitor’s question would reach your agent from here.')}>
                                        Talk to my agent
                                    </Btn>
                                ) : null}
                            </div>
                        </Panel>
                    </div>
                </>
            ) : (
                <InTheApp what={`“${SETTINGS_TABS.find((entry) => entry.value === tab)?.label ?? 'This part'}” is one of the settings pages in the app. The preview shows the first one, “You”.`} />
            )}
        </>
    );
}
