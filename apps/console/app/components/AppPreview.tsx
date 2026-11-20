'use client';

import {
    createContext,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    type ComponentType,
    type CSSProperties,
    type FormEvent,
    type ReactNode,
} from 'react';

import {
    ArrowUp,
    AtSign,
    BadgeCheck,
    BookOpen,
    Bot,
    CalendarClock,
    CalendarDays,
    CalendarPlus,
    Check,
    CircleHelp,
    Coins,
    Compass,
    FileText,
    Inbox,
    Link2,
    LockKeyhole,
    Mail,
    Megaphone,
    MessagesSquare,
    Power,
    ReceiptText,
    Search,
    ShieldCheck,
    ShieldX,
    Sparkles,
    Sun,
    Users,
    X,
    type LucideIcon,
} from 'lucide-react';

import { Mark } from './Mark';
import type { AppId, PersonId } from './Pictures';

type Tone = 'plain' | 'ok' | 'wait' | 'stop';

/** What the visitor decided on one item, for example "Sent to Emma Clarke". */
interface Outcome {
    text: string;
    ok: boolean;
    /** The line this left in the ledger. Null for a check: it changes nothing, so it leaves no receipt. */
    receipt: string | null;
}

interface ChatLine {
    mine: boolean;
    text: string;
}

interface TeamPost {
    team: string;
    text: string;
}

// Everything the visitor does in the preview lives here, above the pages, so a decision made on one page shows on
// the others: approving a meeting under "Needs you" also books it in the calendar and writes a receipt.
interface Ui {
    done: Record<string, Outcome>;
    /** The ids that left a receipt, in the order they were decided. */
    order: string[];
    flags: Record<string, boolean>;
    picks: Record<string, string>;
    chat: ChatLine[];
    posts: TeamPost[];
    /** Something done for the owner. It leaves a receipt: `receipt` when the ledger should say more than `text`. */
    decide(id: string, text: string, more?: { ok?: boolean; receipt?: string }): void;
    /** A check the visitor ran. It changes nothing, so it leaves no receipt. */
    check(id: string, text: string): void;
    flip(id: string): void;
    pick(group: string, value: string): void;
    say(text: string): void;
    post(team: string, text: string): void;
}

const UiContext = createContext<Ui | null>(null);

function useUi(): Ui {
    const ui = useContext(UiContext);
    if (ui === null) throw new Error('This part of the preview must be rendered inside AppPreview');
    return ui;
}

// Nothing is sent anywhere from this page. The persona answers from a short script: each reply says so and points
// at the page of the preview that covers what was asked. The first entry with a matching word wins.
const REPLIES: { words: string[]; reply: string }[] = [
    { words: ['playbook', 'rule'], reply: 'Your rules are in “Playbook”. I only act inside them.' },
    { words: ['mail', 'reply', 'inbox', 'emma'], reply: 'Anything I drafted waits for your OK under “Needs you”. This is a preview, so nothing is sent.' },
    { words: ['meet', 'calendar', 'schedul', 'clara'], reply: 'Meetings that wait for your OK are in “Calendar”. This is a preview, so nothing is booked.' },
    { words: ['vault', 'key', 'safe', 'privat', 'secur', 'seal'], reply: 'Your app keys stay inside the sealed vault. Open “Vault” and press “Check it yourself”.' },
    { words: ['receipt', 'proof', 'history'], reply: 'Every permission and every action leaves a receipt. Decide something here, then open “Receipts”.' },
];
const FALLBACK_REPLY = 'This is a preview, so I can only show you around it. In the app I would start on that now and ask before anything leaves your account.';
const REPLY_DELAY_MS = 900;
/** How long a confirmation stays up. Matches the length of the `ap-toast` animation in globals.css. */
const TOAST_MS = 2600;

function replyTo(text: string): string {
    const asked = text.toLowerCase();
    return REPLIES.find((entry) => entry.words.some((word) => asked.includes(word)))?.reply ?? FALLBACK_REPLY;
}

/** A portrait from /public/people. `persona` marks that person's persona speaking, not the person. */
function Face({ who, size = 28, persona = false }: { who: PersonId; size?: number; persona?: boolean }) {
    return (
        <span className="ap-face" style={{ width: size, height: size }}>
            <img src={`/people/${who}.svg`} alt="" width={size} height={size} loading="lazy" decoding="async" />
            {persona ? (
                <i>
                    <Sparkles size={Math.max(8, Math.round(size * 0.28))} />
                </i>
            ) : null}
        </span>
    );
}

function AppLogo({ app }: { app: AppId }) {
    return <img className="ap-logo" src={`/apps/${app}.svg`} alt="" width={16} height={16} loading="lazy" decoding="async" />;
}

function AppTile({ app, size = 32 }: { app: AppId; size?: number }) {
    return (
        <span className="ap-tile" style={{ width: size, height: size }}>
            <img src={`/apps/${app}.svg`} alt="" width={size} height={size} loading="lazy" decoding="async" />
        </span>
    );
}

/** Agents get a square mark so they never read as people. An agent with nobody behind it gets a dashed one. */
function AgentTile({ unknown = false, size = 30 }: { unknown?: boolean; size?: number }) {
    return (
        <span className={unknown ? 'ap-tile ap-tile--unknown' : 'ap-tile ap-tile--agent'} style={{ width: size, height: size }}>
            {unknown ? <CircleHelp size={Math.round(size * 0.5)} /> : <Bot size={Math.round(size * 0.55)} />}
        </span>
    );
}

function Pill({ tone = 'plain', children }: { tone?: Tone; children: ReactNode }) {
    return <span className={`ap-pill ap-pill--${tone}`}>{children}</span>;
}

function Btn({ kind = 'plain', onPress, children }: { kind?: 'plain' | 'primary' | 'danger'; onPress: () => void; children: ReactNode }) {
    return (
        <button type="button" className={`ap-btn ap-btn--${kind}`} onClick={onPress}>
            {children}
        </button>
    );
}

/** The buttons of one decision until it is made, then what was decided. */
function Decision({ id, children }: { id: string; children: ReactNode }) {
    const outcome = useUi().done[id];
    if (outcome === undefined) return <div className="ap-row">{children}</div>;
    return (
        <p className={outcome.ok ? 'ap-did' : 'ap-did ap-did--no'}>
            {outcome.ok ? <Check size={14} /> : <X size={14} />}
            {outcome.text}
        </p>
    );
}

/** A checkbox. `startsOn` is its state before the visitor touches it. */
function Tick({ id, startsOn = false, children }: { id: string; startsOn?: boolean; children: ReactNode }) {
    const ui = useUi();
    const on = (ui.flags[id] === true) !== startsOn;
    return (
        <button type="button" className={on ? 'ap-check is-on' : 'ap-check'} aria-pressed={on} onClick={() => ui.flip(id)}>
            <i>{on ? <Check size={11} /> : null}</i>
            <span>{children}</span>
        </button>
    );
}

/** An on and off switch that starts on. */
function Switch({ id, label }: { id: string; label: string }) {
    const ui = useUi();
    const on = ui.flags[id] !== true;
    return (
        <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-label={label}
            className={on ? 'ap-switch' : 'ap-switch is-off'}
            onClick={() => ui.flip(id)}
        />
    );
}

function Seg({ group, options }: { group: string; options: { value: string; label: string; count: number | null }[] }) {
    const ui = useUi();
    const current = ui.picks[group] ?? options[0]?.value;
    return (
        <span className="ap-seg">
            {options.map((option) => (
                <button
                    key={option.value}
                    type="button"
                    className={option.value === current ? 'is-on' : undefined}
                    aria-pressed={option.value === current}
                    onClick={() => ui.pick(group, option.value)}
                >
                    {option.label}
                    {option.count === null ? null : <i>{option.count}</i>}
                </button>
            ))}
        </span>
    );
}

function Verified() {
    return <BadgeCheck className="ap-verified" size={14} aria-label="Verified owner" />;
}

function Bar({ title, note, children }: { title: string; note: string; children?: ReactNode }) {
    return (
        <header className="ap-bar">
            <h3>{title}</h3>
            <span className="ap-bar-note">{note}</span>
            <div className="ap-bar-actions">{children}</div>
        </header>
    );
}

/** A message box that really takes text. `line` is the one-row form used in a team. */
function ChatBox({ placeholder, onSend, line = false, children }: { placeholder: string; onSend: (text: string) => void; line?: boolean; children?: ReactNode }) {
    const [text, setText] = useState('');

    function submit(event: FormEvent<HTMLFormElement>): void {
        event.preventDefault();
        const value = text.trim();
        if (value === '') return;
        onSend(value);
        setText('');
    }

    const input = (
        <input
            className="ap-composer-input"
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={placeholder}
            aria-label={placeholder}
            maxLength={160}
        />
    );
    const send = (
        <button type="submit" className="ap-send" aria-label="Send" disabled={text.trim() === ''}>
            <ArrowUp size={16} />
        </button>
    );
    if (line) {
        return (
            <form className="ap-composer ap-composer--line" onSubmit={submit}>
                <AtSign size={15} />
                {input}
                {send}
            </form>
        );
    }
    return (
        <form className="ap-composer" onSubmit={submit}>
            {input}
            <div className="ap-row">
                {children}
                <span className="ap-push" />
                {send}
            </div>
        </form>
    );
}

function TodayPage() {
    const ui = useUi();
    const stopped = ui.flags.stopped === true;
    const reach = appsInReach(ui);
    const emma = ui.done.emma;
    const editing = ui.flags['emma-edit'] === true && emma === undefined;
    const waiting = ui.chat.filter((line) => line.mine).length > ui.chat.filter((line) => !line.mine).length;
    return (
        <div className="ap-split ap-split--rail">
            <section className="ap-col">
                <Bar title="Today" note="Tuesday 17 November" />
                <div className={ui.chat.length === 0 ? 'ap-thread' : 'ap-thread is-scrolled'}>
                    <div className="ap-turn">
                        <Face who="ava" persona size={30} />
                        <div className="ap-turn-body">
                            <p className="ap-who">
                                Your persona<time>08:02</time>
                            </p>
                            <p>Good morning, Ava. Overnight I handled six things and kept three for you to decide.</p>
                            <ul className="ap-ticks">
                                <li>
                                    <Check size={14} />
                                    Answered four routine emails. Copies are in Sent.
                                </li>
                                <li>
                                    <Check size={14} />
                                    Moved your 1:1 with Noah to Thursday. He had a clash.
                                </li>
                                <li>
                                    <Check size={14} />
                                    Turned down a cold sales call, under your rule “no sales calls”.
                                </li>
                            </ul>
                            <div className="ap-card ap-ask">
                                <div className="ap-ask-head">
                                    <AppTile app="gmail" />
                                    <span className="ap-stack">
                                        <b>Send this reply to Emma Clarke?</b>
                                        <small>Re: Pilot pricing for Q1</small>
                                    </span>
                                    {emma === undefined ? <Pill tone="wait">Needs your OK</Pill> : <Pill tone={emma.ok ? 'ok' : 'plain'}>{emma.ok ? 'Sent' : 'Skipped'}</Pill>}
                                </div>
                                <p className={editing ? 'ap-quote is-editing' : 'ap-quote'} contentEditable={editing} suppressContentEditableWarning>
                                    Hi Emma, yes to the pilot at the price we agreed: 4,800 a month for three months. I am free
                                    Tuesday or Thursday afternoon. Does either work?
                                </p>
                                <Decision id="emma">
                                    <Btn kind="primary" onPress={() => ui.decide('emma', 'Sent to Emma Clarke')}>
                                        Approve and send
                                    </Btn>
                                    <Btn onPress={() => ui.flip('emma-edit')}>{editing ? 'Done editing' : 'Edit'}</Btn>
                                    <Btn onPress={() => ui.decide('emma', 'Skipped. Nothing was sent', { ok: false })}>Skip</Btn>
                                </Decision>
                            </div>
                        </div>
                    </div>
                    <p className="ap-said">Who should I meet this week?</p>
                    <div className="ap-turn">
                        <Face who="ava" persona size={30} />
                        <div className="ap-turn-body">
                            <p>Clara Jensen. Her persona and I compared notes this morning.</p>
                            <div className="ap-card ap-match">
                                <Face who="clara" size={40} />
                                <span className="ap-stack ap-stack--wrap">
                                    <b>
                                        Clara Jensen <Verified />
                                    </b>
                                    <small>Head of Partnerships, Northwind Freight</small>
                                    <span>You both run pilots with logistics teams. She is free on Thursday afternoon.</span>
                                </span>
                                <span className="ap-match-act">
                                    <Decision id="intro-clara">
                                        <Btn kind="primary" onPress={() => ui.decide('intro-clara', 'Intro requested', { receipt: "Asked Clara Jensen's persona for an intro" })}>
                                            Ask for an intro
                                        </Btn>
                                    </Decision>
                                    <small>Goes to her persona first</small>
                                </span>
                            </div>
                        </div>
                    </div>
                    {ui.chat.map((line, position) =>
                        // The list only grows, so a line's position is a stable key.
                        line.mine ? (
                            <p key={position} className="ap-said is-new">
                                {line.text}
                            </p>
                        ) : (
                            <div key={position} className="ap-turn is-new">
                                <Face who="ava" persona size={30} />
                                <div className="ap-turn-body">
                                    <p>{line.text}</p>
                                </div>
                            </div>
                        )
                    )}
                    {waiting ? (
                        <div className="ap-turn is-new">
                            <Face who="ava" persona size={30} />
                            <p className="ap-typing" aria-label="Your persona is writing">
                                <i />
                                <i />
                                <i />
                            </p>
                        </div>
                    ) : null}
                </div>
                <ChatBox placeholder="Ask your persona anything" onSend={ui.say}>
                    <span className="ap-chip">
                        {reach.map((app) => (
                            <AppLogo key={app} app={app} />
                        ))}
                        {reachLine(reach.length)}
                    </span>
                </ChatBox>
            </section>

            <aside className="ap-rail">
                <h4>
                    Agent calls<span>3</span>
                </h4>
                <ul className="ap-calls">
                    <li>
                        <Face who="clara" persona size={30} />
                        <span className="ap-stack ap-stack--wrap">
                            <b>Clara&apos;s persona</b>
                            <small>Agreed Thursday 15:00 for the pilot intro</small>
                        </span>
                        <Pill tone="ok">Done</Pill>
                    </li>
                    <li>
                        <AgentTile />
                        <span className="ap-stack ap-stack--wrap">
                            <b>Atlas</b>
                            <small>Research agent with a Concordium badge. Asked for your public notes</small>
                        </span>
                        <Pill tone="wait">Waiting</Pill>
                    </li>
                    <li>
                        <AgentTile unknown />
                        <span className="ap-stack ap-stack--wrap">
                            <b>Unknown agent</b>
                            <small>No Concordium badge, so no known owner</small>
                        </span>
                        <Pill tone="stop">Refused</Pill>
                    </li>
                </ul>
                <h4>In reach</h4>
                {reach.length === 0 ? (
                    <p className="ap-reach-none">{stopped ? 'Nothing while your persona is stopped.' : 'Every app is paused in the Vault.'}</p>
                ) : (
                    <ul className="ap-reach">
                        {reach.map((app) => (
                            <li key={app}>
                                <AppTile app={app} size={34} />
                            </li>
                        ))}
                    </ul>
                )}
                <div className={stopped ? 'ap-sealed is-stopped' : 'ap-sealed'}>
                    {stopped ? <Power size={15} /> : <LockKeyhole size={15} />}
                    <span className="ap-stack ap-stack--wrap">
                        <b>{stopped ? 'Stopped' : 'Vault sealed'}</b>
                        <small>{stopped ? 'Every key is locked until you start it again in the Vault' : 'Checked at 08:02. Running build 9f3c…e21a'}</small>
                    </span>
                </div>
            </aside>
        </div>
    );
}

type QueueMark = { app: AppId } | { who: PersonId };

interface QueueItem {
    id: string;
    mark: QueueMark;
    title: string;
    note: string;
    when: string;
    /** What the request is about. Null where the detail shows the thing itself, as with a drafted reply. */
    card: { title: string; note: string } | null;
    /** Why the persona brought this to its owner. */
    facts: string[];
    yes: { label: string; then: string };
    no: { label: string; then: string };
}

const QUEUE: { group: string; items: QueueItem[] }[] = [
    {
        group: 'Decisions',
        items: [
            {
                id: 'emma',
                mark: { app: 'gmail' },
                title: 'Reply to Emma Clarke',
                note: 'Draft ready. Re: Pilot pricing for Q1',
                when: '08:02',
                card: null,
                facts: [],
                yes: { label: 'Approve and send', then: 'Sent to Emma Clarke' },
                no: { label: 'Decline', then: 'Draft discarded. Nothing was sent' },
            },
            {
                id: 'clara',
                mark: { app: 'calendar' },
                title: 'Book Thursday 15:00 with Clara Jensen',
                note: 'Agreed with her persona',
                when: '07:48',
                card: { title: 'Logistics pilot intro', note: 'Thursday 19 November, 15:00 to 15:30. Video call' },
                facts: [
                    'Logistics pilot intro, 30 minutes, video call',
                    'Your calendar is free from 14:00 to 16:30 that day',
                    'Her persona carries a Verified by Concordium badge',
                ],
                yes: { label: 'Approve', then: 'Booked with Clara, Thursday 15:00' },
                no: { label: 'Decline', then: 'Meeting with Clara declined' },
            },
            {
                id: 'drive',
                mark: { app: 'drive' },
                title: 'Share the Q3 freight deck with Noah',
                note: 'View access. He asked in Teams',
                when: 'Mon',
                card: { title: 'Q3 freight deck', note: 'Google Slides, 14 slides. View access for Noah Becker' },
                facts: [
                    'Noah Becker asked for it in the Northwind pilot team',
                    'View only. Nobody else gets access',
                    'Your rule: a file leaves your Drive only with your OK',
                ],
                yes: { label: 'Share', then: 'Q3 freight deck shared with Noah' },
                no: { label: 'Decline', then: 'Deck not shared' },
            },
        ],
    },
    {
        group: 'Requests',
        items: [
            {
                id: 'tomas',
                mark: { who: 'tomas' },
                title: 'Tomás Ruiz wants to connect',
                note: 'Founder, Portside. Verified by Concordium',
                when: 'Mon',
                card: { title: 'Tomás Ruiz', note: 'Founder, Portside. His persona carries a Verified by Concordium badge' },
                facts: [
                    'His persona asks to open a conversation with yours',
                    'You met at the Portside sync on Monday',
                    'A verified owner stands behind his persona',
                ],
                yes: { label: 'Connect', then: 'Connected with Tomás Ruiz' },
                no: { label: 'Not now', then: 'Request from Tomás declined' },
            },
            {
                id: 'lena',
                mark: { who: 'lena' },
                title: 'Lena Fischer invited you to Design Guild',
                note: 'Team invite',
                when: 'Fri',
                card: { title: 'Design Guild', note: '14 members. Invited by Lena Fischer' },
                facts: ['A team of 14 designers and founders', 'Personas there may share status updates only', 'You can leave at any time'],
                yes: { label: 'Join', then: 'Joined Design Guild' },
                no: { label: 'Not now', then: 'Invite to Design Guild declined' },
            },
        ],
    },
];

const QUEUE_ITEMS = QUEUE.flatMap((section) => section.items);
/** The two meeting proposals that wait on the owner. They drive the number beside "Calendar". */
const PROPOSALS = ['clara', 'oliver'];

const WAITING_ON_OTHERS: { who: PersonId; title: string; note: string }[] = [
    { who: 'sofia', title: 'Coffee with Sofia Marin', note: 'Proposed next Tuesday 10:00. Sent yesterday' },
    { who: 'oliver', title: 'Q3 update for Oliver Grant', note: 'Opened twice. No reply yet' },
];

function QueueMarkOf({ mark, size = 32 }: { mark: QueueMark; size?: number }) {
    return 'app' in mark ? <AppTile app={mark.app} size={size} /> : <Face who={mark.who} size={size} />;
}

function EmmaDetail() {
    const ui = useUi();
    const editing = ui.flags['emma-edit'] === true && ui.done.emma === undefined;
    return (
        <>
            <dl className="ap-meta">
                <div>
                    <dt>To</dt>
                    <dd>
                        <Face who="emma" size={18} />
                        Emma Clarke
                    </dd>
                </div>
                <div>
                    <dt>From</dt>
                    <dd>
                        <Face who="ava" size={18} />
                        Ava Lindqvist, drafted by your persona
                    </dd>
                </div>
            </dl>
            <div className="ap-earlier">
                <Face who="emma" size={28} />
                <div>
                    <p className="ap-who">
                        Emma Clarke<time>Monday 17:20</time>
                    </p>
                    <p>Could you send the pilot pricing before Friday? We would like to start in December.</p>
                </div>
            </div>
            <div className={editing ? 'ap-paper is-editing' : 'ap-paper'} contentEditable={editing} suppressContentEditableWarning>
                <p>Hi Emma,</p>
                <p>
                    Yes to the pilot at the price we agreed: 4,800 a month for three months, starting 1 December. I would rather
                    settle the rest on a call than by email.
                </p>
                <p>I am free Tuesday or Thursday afternoon. Does either work for you?</p>
                <p>Ava</p>
            </div>
            <h4>Why this draft</h4>
            <ul className="ap-sources">
                <li>
                    <AppLogo app="gmail" />
                    Emma asked for pilot pricing on Monday
                </li>
                <li>
                    <BookOpen size={14} />
                    Your playbook says “pilot price is 4,800 a month, never discount in writing”
                </li>
                <li>
                    <AppLogo app="calendar" />
                    You are free Tuesday and Thursday after 14:00
                </li>
            </ul>
        </>
    );
}

function NeedsYouPage() {
    const ui = useUi();
    const tab = ui.picks['needs-tab'] ?? 'open';
    const open = QUEUE_ITEMS.filter((item) => ui.done[item.id] === undefined);
    const decided = QUEUE_ITEMS.filter((item) => ui.done[item.id] !== undefined);
    const shown = tab === 'open' ? open : tab === 'done' ? decided : [];
    const selected = shown.find((item) => item.id === ui.picks.needs) ?? shown[0];
    const outcome = selected === undefined ? undefined : ui.done[selected.id];
    const editing = ui.flags['emma-edit'] === true;

    return (
        <div className="ap-col">
            <Bar title="Needs you" note="Nothing leaves your account until you say so">
                <Seg
                    group="needs-tab"
                    options={[
                        { value: 'open', label: 'Open', count: open.length },
                        { value: 'waiting', label: 'Waiting on others', count: WAITING_ON_OTHERS.length },
                        { value: 'done', label: 'Done', count: decided.length },
                    ]}
                />
            </Bar>
            <div className="ap-split ap-split--list">
                <div className="ap-list">
                    {tab === 'waiting'
                        ? WAITING_ON_OTHERS.map((item) => (
                              <div key={item.title} className="ap-item">
                                  <Face who={item.who} size={32} />
                                  <span className="ap-stack">
                                      <b>{item.title}</b>
                                      <small>{item.note}</small>
                                  </span>
                              </div>
                          ))
                        : QUEUE.map((section) => {
                              const items = section.items.filter((item) => shown.includes(item));
                              if (items.length === 0) return null;
                              return (
                                  <div key={section.group} className="ap-list-group">
                                      <h4>{section.group}</h4>
                                      {items.map((item) => (
                                          <button
                                              key={item.id}
                                              type="button"
                                              className={item === selected ? 'ap-item is-on' : 'ap-item'}
                                              aria-pressed={item === selected}
                                              onClick={() => ui.pick('needs', item.id)}
                                          >
                                              <QueueMarkOf mark={item.mark} />
                                              <span className="ap-stack">
                                                  <b>{item.title}</b>
                                                  <small>{ui.done[item.id]?.text ?? item.note}</small>
                                              </span>
                                              <time>{item.when}</time>
                                          </button>
                                      ))}
                                  </div>
                              );
                          })}
                    {tab !== 'waiting' && shown.length === 0 ? (
                        <p className="ap-empty">{tab === 'open' ? 'Nothing is waiting on you.' : 'Nothing decided yet.'}</p>
                    ) : null}
                </div>
                {selected === undefined ? (
                    <article className="ap-detail ap-detail--empty">
                        <Check size={22} />
                        <p>{tab === 'waiting' ? 'These wait on someone else. Your persona follows up for you.' : tab === 'open' ? 'All clear. Your persona will bring you the next decision.' : 'What you decide appears here, each with a receipt.'}</p>
                    </article>
                ) : (
                    <article className="ap-detail" key={selected.id}>
                        <header>
                            <QueueMarkOf mark={selected.mark} size={36} />
                            <span className="ap-stack">
                                <b className="ap-h">{selected.title}</b>
                                <small>{selected.note}</small>
                            </span>
                            {outcome === undefined ? <Pill tone="wait">Needs your OK</Pill> : <Pill tone={outcome.ok ? 'ok' : 'plain'}>{outcome.ok ? 'Done' : 'Declined'}</Pill>}
                        </header>
                        {selected.id === 'emma' ? (
                            <EmmaDetail />
                        ) : (
                            <>
                                {selected.card === null ? null : (
                                    <div className="ap-card ap-proposal">
                                        <QueueMarkOf mark={selected.mark} size={36} />
                                        <span className="ap-stack">
                                            <b>{selected.card.title}</b>
                                            <small>{selected.card.note}</small>
                                        </span>
                                    </div>
                                )}
                                <h4>What your persona found</h4>
                                <ul className="ap-sources">
                                    {selected.facts.map((fact) => (
                                        <li key={fact}>
                                            <Check size={14} />
                                            {fact}
                                        </li>
                                    ))}
                                </ul>
                            </>
                        )}
                        <footer className="ap-actions">
                            <Decision id={selected.id}>
                                <Btn kind="primary" onPress={() => ui.decide(selected.id, selected.yes.then)}>
                                    {selected.yes.label}
                                </Btn>
                                {selected.id === 'emma' ? <Btn onPress={() => ui.flip('emma-edit')}>{editing ? 'Done editing' : 'Edit draft'}</Btn> : null}
                                <Btn onPress={() => ui.decide(selected.id, selected.no.then, { ok: false })}>{selected.no.label}</Btn>
                            </Decision>
                            <span className="ap-push" />
                            {selected.id === 'emma' ? <Tick id="always-emma">Always allow replies to Emma</Tick> : null}
                        </footer>
                    </article>
                )}
            </div>
        </div>
    );
}

type ThreadMark = { who: PersonId } | { agent: true };

const THREADS: { mark: ThreadMark; name: string; role: string; last: string; when: string; tag: string }[] = [
    { mark: { who: 'clara' }, name: 'Clara Jensen', role: 'Head of Partnerships, Northwind Freight', last: 'Thursday 15:00 to 15:30 works.', when: '07:48', tag: 'Persona handling' },
    { mark: { who: 'noah' }, name: 'Noah Becker', role: 'Operations, Fjordline Logistics', last: 'Thanks, Thursday is better for me.', when: 'Mon', tag: '' },
    { mark: { agent: true }, name: 'Atlas', role: 'Research agent with a Concordium badge', last: 'Asked for your public notes on freight pilots', when: 'Mon', tag: 'Agent' },
    { mark: { who: 'tomas' }, name: 'Tomás Ruiz', role: 'Founder, Portside', last: 'Wants to connect', when: 'Mon', tag: 'New' },
    { mark: { who: 'emma' }, name: 'Emma Clarke', role: 'Procurement, Northwind Freight', last: 'Could you send the pilot pricing?', when: 'Mon', tag: '' },
    { mark: { who: 'lena' }, name: 'Lena Fischer', role: 'Design Guild', last: 'See you at the guild meetup.', when: 'Fri', tag: '' },
];

function ThreadMarkOf({ mark, size }: { mark: ThreadMark; size: number }) {
    return 'who' in mark ? <Face who={mark.who} size={size} /> : <AgentTile size={size} />;
}

function ClaraThread() {
    const ui = useUi();
    const agents = (ui.picks['talk-view'] ?? 'agents') === 'agents';
    const mine = ui.flags.takeover === true;
    return (
        <>
            <div className="ap-log">
                {agents ? (
                    <>
                        <p className="ap-day">Monday, 16:10</p>
                        <p className="ap-note">
                            <ShieldCheck size={13} />
                            Badge checked on Concordium. A verified owner stands behind Clara&apos;s persona.
                        </p>
                        <div className="ap-msg is-mine">
                            <div>
                                <p className="ap-who">Your persona</p>
                                <p className="ap-bubble">Ava read Clara&apos;s post on pilot contracts and would like an intro.</p>
                            </div>
                            <Face who="ava" persona size={28} />
                        </div>
                        <div className="ap-msg">
                            <Face who="clara" persona size={28} />
                            <div>
                                <p className="ap-who">Clara&apos;s persona</p>
                                <p className="ap-bubble">Clara is open to it. She is looking for founders in freight software.</p>
                            </div>
                        </div>
                        <p className="ap-day">Today, 07:41</p>
                        <div className="ap-msg">
                            <Face who="clara" persona size={28} />
                            <div>
                                <p className="ap-who">Clara&apos;s persona</p>
                                <p className="ap-bubble">
                                    Is Ava free on Thursday afternoon for 30 minutes? Clara would like to talk about the logistics pilot.
                                </p>
                            </div>
                        </div>
                        <p className="ap-note">
                            <CalendarDays size={13} />
                            Your persona checked your calendar. Free or busy only, no event details.
                        </p>
                        <div className="ap-msg is-mine">
                            <div>
                                <p className="ap-who">Your persona</p>
                                <p className="ap-bubble">Thursday 15:00 to 15:30 works. Video call?</p>
                            </div>
                            <Face who="ava" persona size={28} />
                        </div>
                    </>
                ) : (
                    <>
                        <p className="ap-day">Today, 07:52</p>
                        <div className="ap-msg">
                            <Face who="clara" size={28} />
                            <div>
                                <p className="ap-who">Clara Jensen</p>
                                <p className="ap-bubble">Hi Ava, our personas found us a slot. Looking forward to Thursday.</p>
                            </div>
                        </div>
                        <p className="ap-note">Messages people write themselves are here. What the two personas said is under Agent activity.</p>
                    </>
                )}
                <div className="ap-card ap-proposal">
                    <AppTile app="calendar" size={36} />
                    <span className="ap-stack">
                        <b>Logistics pilot intro</b>
                        <small>Thursday 19 November, 15:00 to 15:30. Video call</small>
                    </span>
                    <Decision id="clara">
                        <Btn kind="primary" onPress={() => ui.decide('clara', 'Booked with Clara, Thursday 15:00')}>
                            Approve
                        </Btn>
                        <Btn onPress={() => ui.decide('clara', 'Asked Clara for another time', { ok: false })}>Suggest another time</Btn>
                    </Decision>
                </div>
            </div>
            <footer className="ap-handoff">
                <Sparkles size={14} />
                {mine ? 'You are answering this conversation yourself.' : 'Your persona is handling this conversation.'}
                <span className="ap-push" />
                <Btn onPress={() => ui.flip('takeover')}>{mine ? 'Hand back to persona' : 'Take over'}</Btn>
            </footer>
        </>
    );
}

function TalksPage() {
    const ui = useUi();
    const thread = THREADS.find((entry) => entry.name === ui.picks.thread) ?? THREADS[0];
    if (thread === undefined) return null;
    const isClara = thread.name === 'Clara Jensen';
    return (
        <div className="ap-split ap-split--list">
            <div className="ap-list ap-list--full">
                <div className="ap-list-head">
                    <h3>Conversations</h3>
                </div>
                {THREADS.map((entry) => (
                    <button
                        key={entry.name}
                        type="button"
                        className={entry === thread ? 'ap-item is-on' : 'ap-item'}
                        aria-pressed={entry === thread}
                        onClick={() => ui.pick('thread', entry.name)}
                    >
                        <ThreadMarkOf mark={entry.mark} size={32} />
                        <span className="ap-stack">
                            <b>{entry.name}</b>
                            <small>{entry.last}</small>
                            {entry.tag === '' ? null : <em>{entry.tag}</em>}
                        </span>
                        <time>{entry.when}</time>
                    </button>
                ))}
            </div>
            <section className="ap-col" key={thread.name}>
                <header className="ap-bar">
                    <ThreadMarkOf mark={thread.mark} size={30} />
                    <span className="ap-stack">
                        <b>
                            {thread.name} {'who' in thread.mark ? <Verified /> : null}
                        </b>
                        <small>{thread.role}</small>
                    </span>
                    <div className="ap-bar-actions">
                        {isClara ? (
                            <Seg
                                group="talk-view"
                                options={[
                                    { value: 'agents', label: 'Agent activity', count: null },
                                    { value: 'people', label: 'Conversation', count: null },
                                ]}
                            />
                        ) : null}
                    </div>
                </header>
                {isClara ? (
                    <ClaraThread />
                ) : (
                    <div className="ap-log">
                        <p className="ap-day">{thread.when}</p>
                        <div className="ap-msg">
                            <ThreadMarkOf mark={thread.mark} size={28} />
                            <div>
                                <p className="ap-who">{thread.name}</p>
                                <p className="ap-bubble">{thread.last}</p>
                            </div>
                        </div>
                        <p className="ap-note">This preview keeps one conversation in full: Clara Jensen.</p>
                    </div>
                )}
            </section>
        </div>
    );
}

const DAYS = [
    { name: 'Mon', date: '16' },
    { name: 'Tue', date: '17' },
    { name: 'Wed', date: '18' },
    { name: 'Thu', date: '19' },
    { name: 'Fri', date: '20' },
];
const TODAY_COLUMN = 1;
const FIRST_HOUR = 9;
const HOURS = ['09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '17:00'];

interface CalendarEvent {
    /** Set on an event that is still a proposal: the decision that settles it. */
    proposal: string | null;
    day: number;
    start: number;
    hours: number;
    title: string;
    note: string;
    kind: 'mine' | 'persona' | 'pending' | 'focus';
}

const EVENTS: CalendarEvent[] = [
    { proposal: null, day: 0, start: 9.5, hours: 0.5, title: 'Team standup', note: '', kind: 'mine' },
    { proposal: null, day: 0, start: 14, hours: 1, title: 'Portside sync', note: 'Tomás Ruiz', kind: 'mine' },
    { proposal: null, day: 1, start: 9, hours: 2, title: 'Focus time', note: 'Kept clear by your persona', kind: 'focus' },
    { proposal: null, day: 1, start: 13, hours: 1, title: 'Lunch with Lena', note: 'Harbour Kitchen', kind: 'mine' },
    { proposal: null, day: 2, start: 10, hours: 1, title: 'Design review', note: 'Sofia Marin', kind: 'mine' },
    { proposal: null, day: 2, start: 15, hours: 1, title: 'Investor update', note: 'Booked by your persona', kind: 'persona' },
    { proposal: null, day: 3, start: 9, hours: 2, title: 'Focus time', note: 'Kept clear by your persona', kind: 'focus' },
    { proposal: null, day: 3, start: 11, hours: 0.5, title: '1:1 with Noah', note: '', kind: 'persona' },
    { proposal: 'clara', day: 3, start: 15, hours: 0.75, title: 'Pilot intro, Clara', note: 'Needs your OK', kind: 'pending' },
    { proposal: null, day: 4, start: 10, hours: 1, title: 'Pricing call, Emma', note: 'Booked by your persona', kind: 'persona' },
    { proposal: null, day: 4, start: 13, hours: 4, title: 'No meetings', note: 'Friday afternoons are yours', kind: 'focus' },
];

function CalendarPage() {
    const ui = useUi();
    // A proposal that was approved becomes a booked event. One that was turned down leaves the week.
    const events = EVENTS.flatMap((event): CalendarEvent[] => {
        const outcome = event.proposal === null ? undefined : ui.done[event.proposal];
        if (outcome === undefined) return [event];
        return outcome.ok ? [{ ...event, kind: 'persona', note: 'Booked by your persona' }] : [];
    });
    const waiting = PROPOSALS.filter((id) => ui.done[id] === undefined).length;
    return (
        <div className="ap-col">
            <Bar title="Calendar" note="16 to 20 November" />
            <div className="ap-cal">
                <div className="ap-week">
                    <span className="ap-week-corner" />
                    {DAYS.map((day, column) => (
                        <span key={day.name} className={column === TODAY_COLUMN ? 'ap-dayname is-today' : 'ap-dayname'}>
                            {day.name}
                            <b>{day.date}</b>
                        </span>
                    ))}
                    <div className="ap-hours">
                        {HOURS.map((hour, row) => (
                            <span key={hour} style={{ '--s': row } as CSSProperties}>
                                {hour}
                            </span>
                        ))}
                    </div>
                    {DAYS.map((day, column) => (
                        <div key={day.name} className={column === TODAY_COLUMN ? 'ap-daycol is-today' : 'ap-daycol'}>
                            {events
                                .filter((event) => event.day === column)
                                .map((event) => (
                                    <div
                                        key={event.title}
                                        className={`ap-ev ap-ev--${event.kind}`}
                                        style={{ '--s': event.start - FIRST_HOUR, '--d': event.hours } as CSSProperties}
                                    >
                                        <b>{event.title}</b>
                                        {event.note === '' || event.hours < 0.75 ? null : <small>{event.note}</small>}
                                    </div>
                                ))}
                            {column === TODAY_COLUMN ? <i className="ap-now" /> : null}
                        </div>
                    ))}
                </div>
                <aside className="ap-props">
                    <h4>
                        Waiting on you<span>{waiting}</span>
                    </h4>
                    <div className="ap-card ap-prop">
                        <div className="ap-prop-top">
                            <Face who="clara" size={30} />
                            <span className="ap-stack">
                                <b>Pilot intro</b>
                                <small>Clara Jensen. Thu 15:00 to 15:30</small>
                            </span>
                        </div>
                        <Decision id="clara">
                            <Btn kind="primary" onPress={() => ui.decide('clara', 'Booked with Clara, Thursday 15:00')}>
                                Approve
                            </Btn>
                            <Btn onPress={() => ui.decide('clara', 'Asked Clara for another time', { ok: false })}>Another time</Btn>
                        </Decision>
                    </div>
                    <div className="ap-card ap-prop">
                        <div className="ap-prop-top">
                            <Face who="oliver" size={30} />
                            <span className="ap-stack">
                                <b>Seed round catch-up</b>
                                <small>Oliver Grant. Fri 16:00 to 16:30</small>
                            </span>
                        </div>
                        <p className="ap-clash">Falls in your Friday afternoon with no meetings.</p>
                        <Decision id="oliver">
                            <Btn onPress={() => ui.decide('oliver', 'Offered Oliver Monday 11:00')}>Offer Monday</Btn>
                            <Btn onPress={() => ui.decide('oliver', 'Catch-up with Oliver declined', { ok: false })}>Decline</Btn>
                        </Decision>
                    </div>
                    <h4>
                        Waiting on them<span>1</span>
                    </h4>
                    <div className="ap-card ap-prop">
                        <div className="ap-prop-top">
                            <Face who="sofia" size={30} />
                            <span className="ap-stack">
                                <b>Coffee</b>
                                <small>Sofia Marin. Sent yesterday</small>
                            </span>
                        </div>
                    </div>
                </aside>
            </div>
        </div>
    );
}

type Circle = 'founders' | 'investors' | 'operators' | 'researchers';

const NETWORK: { who: PersonId; name: string; role: string; why: string; verified: boolean; circle: Circle }[] = [
    { who: 'clara', name: 'Clara Jensen', role: 'Head of Partnerships, Northwind Freight', why: 'Runs logistics pilots like yours. Free on Thursday afternoon.', verified: true, circle: 'operators' },
    { who: 'oliver', name: 'Oliver Grant', role: 'Partner, Harbourline Capital', why: 'Invests at seed in freight software. Read your Q3 update.', verified: true, circle: 'investors' },
    { who: 'lucas', name: 'Lucas Meyer', role: 'Founder and CTO, Kestrel Routing', why: 'Builds the routing service your pilot depends on.', verified: true, circle: 'founders' },
    { who: 'sofia', name: 'Sofia Marin', role: 'Design Lead, Tidewater', why: 'You both spoke at Nordic Product Week last year.', verified: true, circle: 'operators' },
    { who: 'jonas', name: 'Jonas Weber', role: 'COO, Baltic Lines', why: 'Asked Noah about your pilot last week.', verified: true, circle: 'operators' },
    { who: 'mia', name: 'Mia Hoffmann', role: 'Researcher, port congestion models', why: 'Her paper is cited in your playbook. She has no persona yet.', verified: false, circle: 'researchers' },
];

const CIRCLES: { value: string; label: string }[] = [
    { value: 'all', label: 'For you' },
    { value: 'founders', label: 'Founders' },
    { value: 'investors', label: 'Investors' },
    { value: 'operators', label: 'Operators' },
    { value: 'researchers', label: 'Researchers' },
];

function NetworkPage() {
    const ui = useUi();
    const circle = ui.picks.circle ?? 'all';
    const query = (ui.picks['net-q'] ?? '').toLowerCase();
    const people = NETWORK.filter(
        (person) =>
            (circle === 'all' || person.circle === circle) &&
            (query === '' || `${person.name} ${person.role} ${person.why}`.toLowerCase().includes(query))
    );
    return (
        <div className="ap-col">
            <Bar title="Network" note="People your persona thinks you should know">
                <label className="ap-field">
                    <Search size={14} />
                    <input
                        value={ui.picks['net-q'] ?? ''}
                        onChange={(event) => ui.pick('net-q', event.target.value)}
                        placeholder="Search roles, topics, companies or names"
                        aria-label="Search your network"
                        maxLength={60}
                    />
                </label>
            </Bar>
            <div className="ap-filters">
                {CIRCLES.map((entry) => (
                    <button
                        key={entry.value}
                        type="button"
                        className={entry.value === circle ? 'ap-filter is-on' : 'ap-filter'}
                        aria-pressed={entry.value === circle}
                        onClick={() => ui.pick('circle', entry.value)}
                    >
                        {entry.label}
                    </button>
                ))}
                <span className="ap-push" />
                <span className="ap-bar-note">Sorted by fit</span>
            </div>
            <div className="ap-net">
                <div className="ap-col">
                    <ul className="ap-people">
                        {people.map((person) => (
                            <li key={person.who} className="ap-person">
                                <span className="ap-person-id">
                                    <Face who={person.who} size={38} />
                                    <span className="ap-stack">
                                        <b>
                                            {person.name} {person.verified ? <Verified /> : null}
                                        </b>
                                        <small>{person.role}</small>
                                    </span>
                                </span>
                                <span className="ap-person-why">{person.why}</span>
                                <Decision id={`intro-${person.who}`}>
                                    {person.verified ? (
                                        <Btn onPress={() => ui.decide(`intro-${person.who}`, 'Intro requested', { receipt: `Asked ${person.name}'s persona for an intro` })}>
                                            Ask for an intro
                                        </Btn>
                                    ) : (
                                        <Btn onPress={() => ui.decide(`intro-${person.who}`, 'Invite sent', { receipt: `Invited ${person.name} to Playdeck` })}>
                                            Invite
                                        </Btn>
                                    )}
                                </Decision>
                            </li>
                        ))}
                    </ul>
                    {people.length === 0 ? <p className="ap-empty">Nobody here matches that search.</p> : null}
                    <p className="ap-footnote">
                        <ShieldCheck size={14} />A blue tick is a Verified by Concordium badge. An intro goes to the other persona first.
                    </p>
                </div>
                <aside className="ap-yours">
                    <h4>Your public card</h4>
                    <div className="ap-card ap-mycard">
                        <Face who="ava" size={56} />
                        <b className="ap-h">
                            Ava Lindqvist <Verified />
                        </b>
                        <small>Founder, Fjordline Logistics</small>
                        <div className="ap-tags">
                            <Pill>Logistics pilots</Pill>
                            <Pill>Seed round</Pill>
                            <Pill>Nordic freight</Pill>
                        </div>
                        <p>Open to intros from freight operators and seed investors.</p>
                    </div>
                    <p className="ap-link">
                        <Link2 size={13} />
                        <code>playdeck.co/ava</code>
                    </p>
                    <div className="ap-sealed">
                        <BadgeCheck size={15} />
                        <span className="ap-stack ap-stack--wrap">
                            <b>Verified by Concordium</b>
                            <small>Anyone can check a real person stands behind your persona, without learning who.</small>
                        </span>
                    </div>
                </aside>
            </div>
        </div>
    );
}

interface Member {
    who: PersonId;
    name: string;
    note: string;
    state: 'here' | 'away' | 'off';
}

interface Team {
    id: string;
    mark: string;
    tone: 'a' | 'b' | 'c';
    name: string;
    /** How many people are in the team. `members` lists only the first few. */
    size: number;
    members: Member[];
}

const ME: Member = { who: 'ava', name: 'Ava Lindqvist', note: 'You', state: 'here' };

const TEAMS: Team[] = [
    {
        id: 'np',
        mark: 'NP',
        tone: 'a',
        name: 'Northwind pilot',
        size: 4,
        members: [
            ME,
            { who: 'noah', name: 'Noah Becker', note: 'Away. Persona answering', state: 'away' },
            { who: 'emma', name: 'Emma Clarke', note: 'Northwind Freight', state: 'here' },
            { who: 'clara', name: 'Clara Jensen', note: 'Guest', state: 'off' },
        ],
    },
    {
        id: 'fc',
        mark: 'FC',
        tone: 'b',
        name: 'Founders circle',
        size: 12,
        members: [
            ME,
            { who: 'lucas', name: 'Lucas Meyer', note: 'Kestrel Routing', state: 'here' },
            { who: 'tomas', name: 'Tomás Ruiz', note: 'Portside', state: 'away' },
        ],
    },
    {
        id: 'dg',
        mark: 'DG',
        tone: 'c',
        name: 'Design Guild',
        size: 14,
        members: [
            { who: 'lena', name: 'Lena Fischer', note: 'Invited you', state: 'here' },
            { who: 'sofia', name: 'Sofia Marin', note: 'Tidewater', state: 'here' },
        ],
    },
];

/** The team whose conversation the preview shows in full. */
const PILOT_TEAM = 'np';
/** The team the owner is only invited to. Accepting Lena's invite under "Needs you" makes them a member. */
const INVITED_TEAM = 'dg';

const MAY_SHARE: { id: string; label: string; startsOn: boolean }[] = [
    { id: 'share-status', label: 'Status updates', startsOn: true },
    { id: 'share-busy', label: 'Free or busy times', startsOn: true },
    { id: 'share-mail', label: 'Email content', startsOn: false },
    { id: 'share-files', label: 'Files', startsOn: false },
];

function Posted({ text }: { text: string }) {
    return (
        <div className="ap-post is-new">
            <Face who="ava" size={30} />
            <div>
                <p className="ap-who">
                    Ava Lindqvist<time>now</time>
                </p>
                <p>{text}</p>
            </div>
        </div>
    );
}

function PilotFeed({ posts }: { posts: TeamPost[] }) {
    // Two new posts fit under the stored ones. From the third on, the oldest lines run off the top.
    const scrolled = posts.length > 2;
    return (
        <div className={scrolled ? 'ap-feed is-scrolled' : 'ap-feed'}>
            <p className="ap-day">Monday</p>
            <div className="ap-post">
                <Face who="emma" size={30} />
                <div>
                    <p className="ap-who">
                        Emma Clarke<time>09:50</time>
                    </p>
                    <p>Can we move the pricing call to Friday? Thursday is full on my side.</p>
                </div>
            </div>
            <p className="ap-note">
                <CalendarDays size={13} />
                Ava&apos;s persona moved the pricing call to Friday 10:00. Both calendars are updated.
            </p>
            <div className="ap-post">
                <Face who="noah" size={30} />
                <div>
                    <p className="ap-who">
                        Noah Becker<time>10:12</time>
                    </p>
                    <p>Contract draft is with legal. I am out until Wednesday.</p>
                </div>
            </div>
            <p className="ap-day">Today</p>
            <div className="ap-post">
                <Face who="ava" size={30} />
                <div>
                    <p className="ap-who">
                        Ava Lindqvist<time>11:30</time>
                    </p>
                    <p>
                        <span className="ap-mention">@Noah&apos;s persona</span> where is the contract draft now?
                    </p>
                </div>
            </div>
            <div className="ap-post">
                <Face who="noah" persona size={30} />
                <div>
                    <p className="ap-who">
                        Noah&apos;s persona<time>11:30</time>
                    </p>
                    <div className="ap-answer">
                        <p>
                            Draft 3 went to legal on Monday. Two clauses are still open: the liability cap and the notice
                            period. Noah is back on Wednesday.
                        </p>
                        <p className="ap-source">
                            <FileText size={13} />
                            From Noah&apos;s shared notes. Noah allows status updates to this team.
                        </p>
                    </div>
                </div>
            </div>
            <div className="ap-post">
                <Face who="emma" size={30} />
                <div>
                    <p className="ap-who">
                        Emma Clarke<time>11:42</time>
                    </p>
                    <p>Good. I will hold Friday for the pricing call.</p>
                </div>
            </div>
            {posts.map((entry, position) => (
                // The list only grows, so a post's position is a stable key.
                <Posted key={position} text={entry.text} />
            ))}
        </div>
    );
}

/** What an empty team feed says. `invite` is what the owner did with the invite to the team they are invited to. */
function quietLine(invited: boolean, invite: Outcome | undefined): string {
    if (!invited) return 'Quiet today. The last update here was on Friday.';
    if (invite === undefined) return 'You have an invite to this team. Accept it under “Needs you”.';
    return invite.ok ? 'You joined Design Guild. Say hello.' : 'You declined this invite.';
}

function TeamsPage() {
    const ui = useUi();
    const team = TEAMS.find((entry) => entry.id === ui.picks['team']) ?? TEAMS[0];
    if (team === undefined) return null;

    const invite = ui.done['lena'];
    const joined = invite?.ok === true;
    const invited = team.id === INVITED_TEAM;
    const inside = !invited || joined;
    const members = invited && joined ? [ME, ...team.members] : team.members;
    const size = invited && joined ? team.size + 1 : team.size;
    const posts = ui.posts.filter((entry) => entry.team === team.id);

    const noteOf = (entry: Team): string => {
        if (entry.id !== INVITED_TEAM) return `${entry.size} members`;
        if (invite === undefined) return 'Invite waiting';
        return invite.ok ? `${entry.size + 1} members` : 'Invite declined';
    };

    return (
        <div className="ap-teams">
            <div className="ap-list ap-list--full">
                <div className="ap-list-head">
                    <h3>Teams</h3>
                </div>
                {TEAMS.map((entry) => (
                    <button
                        key={entry.id}
                        type="button"
                        className={entry === team ? 'ap-item is-on' : 'ap-item'}
                        aria-pressed={entry === team}
                        onClick={() => ui.pick('team', entry.id)}
                    >
                        <span className={`ap-teammark ap-teammark--${entry.tone}`}>{entry.mark}</span>
                        <span className="ap-stack">
                            <b>{entry.name}</b>
                            <small>{noteOf(entry)}</small>
                        </span>
                    </button>
                ))}
            </div>
            <section className="ap-col" key={team.id}>
                <Bar title={team.name} note={inside ? "Ask any member's persona for an update" : 'Invite from Lena Fischer'}>
                    <span className="ap-faces">
                        {members
                            .filter((member) => member !== ME)
                            .slice(0, 3)
                            .map((member) => (
                                <Face key={member.who} who={member.who} size={24} />
                            ))}
                    </span>
                </Bar>
                {team.id === PILOT_TEAM ? (
                    <PilotFeed posts={posts} />
                ) : posts.length === 0 ? (
                    <div className="ap-feed ap-feed--quiet">
                        <p className="ap-empty">{quietLine(invited, invite)}</p>
                    </div>
                ) : (
                    <div className="ap-feed">
                        {posts.map((entry, position) => (
                            <Posted key={position} text={entry.text} />
                        ))}
                    </div>
                )}
                {inside ? <ChatBox line placeholder="Message the team, or @ a persona" onSend={(text) => ui.post(team.id, text)} /> : null}
            </section>
            <aside className="ap-teamside">
                <h4>
                    Members<span>{size}</span>
                </h4>
                <ul className="ap-members">
                    {members.map((member) => (
                        <li key={member.who}>
                            <Face who={member.who} size={28} />
                            <span className="ap-stack">
                                <b>{member.name}</b>
                                <small>{member.note}</small>
                            </span>
                            <i className={member.state === 'here' ? 'ap-dot' : `ap-dot ap-dot--${member.state}`} />
                        </li>
                    ))}
                </ul>
                {size > members.length ? <p className="ap-more">and {size - members.length} more</p> : null}
                {inside ? (
                    <>
                        <h4>Your persona may share here</h4>
                        <div className="ap-allow">
                            {MAY_SHARE.map((entry) => (
                                <Tick key={entry.id} id={`${entry.id}-${team.id}`} startsOn={entry.startsOn}>
                                    {entry.label}
                                </Tick>
                            ))}
                        </div>
                    </>
                ) : null}
            </aside>
        </div>
    );
}

const RULES = [
    { rule: 'Pilot price is 4,800 a month', from: 'From “How to reply for me”' },
    { rule: 'Never discount in writing', from: 'From “Never”' },
    { rule: 'No sales calls', from: 'From “Never”' },
    { rule: 'Nothing booked before 11:00', from: 'From “Never”' },
];

const BOOK_VIEWS = [
    { value: 'words', label: 'In your words', count: null },
    { value: 'rules', label: 'Rules', count: null },
];

const RULE_MODES = {
    ask: 'Ask me first',
    alone: 'Do it alone',
    never: 'Never',
};

type RuleMode = keyof typeof RULE_MODES;

// The same five kinds of act, and the same choices for each, as the app's Rules page.
const ABILITIES: { id: string; icon: LucideIcon; name: string; does: string; modes: RuleMode[]; startsOn: RuleMode }[] = [
    { id: 'meetings', icon: CalendarClock, name: 'Propose a meeting', does: 'Offer someone a time in your name. They still have to accept.', modes: ['ask', 'alone', 'never'], startsOn: 'alone' },
    { id: 'calendar', icon: CalendarPlus, name: 'Change your calendar', does: 'Add an event to your calendar, or remove one.', modes: ['ask', 'never'], startsOn: 'ask' },
    { id: 'mail', icon: Mail, name: 'Send mail', does: 'Send an email from your address.', modes: ['ask', 'never'], startsOn: 'ask' },
    { id: 'posts', icon: Megaphone, name: 'Post or message on social apps', does: 'Post, or send a direct message, on X or LinkedIn.', modes: ['ask', 'never'], startsOn: 'never' },
    { id: 'payments', icon: Coins, name: 'Pay another agent', does: 'Pay for something another agent sells, inside your limit.', modes: ['ask', 'never'], startsOn: 'ask' },
];

/** The second half of the playbook: what the persona does when another agent asks it to act. */
function RulesView() {
    const ui = useUi();
    return (
        <div className="ap-ruleset">
            <p className="ap-ruleset-intro">
                What your persona does when someone else&rsquo;s agent asks it to act for you. These are checked outside the model, so nothing written in an email can change them.
            </p>
            <ul>
                {ABILITIES.map((ability) => {
                    const current = ui.picks[`rule-${ability.id}`] ?? ability.startsOn;
                    return (
                        <li key={ability.id}>
                            <span className="ap-ruleset-ico">
                                <ability.icon size={15} />
                            </span>
                            <span className="ap-stack ap-stack--wrap">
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
            <p className="ap-ruleset-note">
                <ReceiptText size={14} />
                Every change here, and every request a rule turns down, is written to your receipts.
            </p>
        </div>
    );
}

/** A paragraph of the playbook the visitor can type in. `caret` shows a waiting caret until they do. */
function Editable({ caret = false, onEdit, children }: { caret?: boolean; onEdit: () => void; children: string }) {
    return (
        <p className={caret ? 'ap-edit ap-caret' : 'ap-edit'} contentEditable suppressContentEditableWarning spellCheck={false} onInput={onEdit}>
            {children}
        </p>
    );
}

function PlaybookPage() {
    const ui = useUi();
    const edited = ui.picks['book-saved'] === 'now';
    const touch = (): void => {
        if (!edited) ui.pick('book-saved', 'now');
    };
    if (ui.picks['book-view'] === 'rules') {
        return (
            <div className="ap-col">
                <Bar title="Playbook" note="How your persona acts for you, and what it may never do alone">
                    <Seg group="book-view" options={BOOK_VIEWS} />
                </Bar>
                <RulesView />
            </div>
        );
    }
    return (
        <div className="ap-col">
            <Bar title="Playbook" note={edited ? 'Saved just now' : 'Saved 2 minutes ago'}>
                <Seg group="book-view" options={BOOK_VIEWS} />
            </Bar>
            <div className="ap-book">
                <div className="ap-doc">
                    <p className="ap-doc-title">How to act for me</p>
                    <h5>What I am working on</h5>
                    <Editable onEdit={touch}>Closing three logistics pilots before January. Northwind is closest. Portside and Baltic Lines are warm.</Editable>
                    <h5>Who I want to meet</h5>
                    <Editable onEdit={touch}>Operations leads at freight companies with 50 to 500 trucks. Seed investors who know logistics.</Editable>
                    <h5>How to reply for me</h5>
                    <Editable caret onEdit={touch}>
                        Short and direct. Always offer two time slots. The pilot price is 4,800 a month and it does not move
                    </Editable>
                    <h5>Never</h5>
                    <ul className="ap-bullets">
                        <li>Discount in writing</li>
                        <li>Take sales calls</li>
                        <li>Book anything before 11:00</li>
                    </ul>
                    <h5>To do</h5>
                    <div className="ap-todos">
                        <Tick id="todo-oliver">Follow up with Oliver about the seed round</Tick>
                        <Tick id="todo-emma" startsOn>
                            Send Emma the pilot terms
                        </Tick>
                    </div>
                </div>
                <aside className="ap-took">
                    <h4>
                        Rules your persona took from this<span>4</span>
                    </h4>
                    <ul className="ap-rules">
                        {RULES.map((item) => (
                            <li key={item.rule}>
                                <ShieldCheck size={15} />
                                <span className="ap-stack ap-stack--wrap">
                                    <b>{item.rule}</b>
                                    <small>{item.from}</small>
                                </span>
                            </li>
                        ))}
                    </ul>
                    <div className="ap-sealed">
                        <LockKeyhole size={15} />
                        <span className="ap-stack ap-stack--wrap">
                            <b>Only your persona reads this</b>
                            <small>It is opened inside the vault and nowhere else.</small>
                        </span>
                    </div>
                </aside>
            </div>
        </div>
    );
}

const CONNECTIONS: { app: AppId; name: string; scope: string; used: string; sealed: boolean }[] = [
    { app: 'gmail', name: 'Gmail', scope: 'Reads mail and drafts replies. Sending needs your OK.', used: '2 min ago', sealed: true },
    { app: 'calendar', name: 'Google Calendar', scope: 'Reads your events. Changes by others need your OK.', used: '14 min ago', sealed: true },
    { app: 'drive', name: 'Google Drive', scope: 'Reads the files you pick. Sharing needs your OK.', used: 'Yesterday', sealed: true },
    { app: 'linkedin', name: 'LinkedIn', scope: 'Reads your profile and your posts.', used: 'Monday', sealed: true },
    { app: 'telegram', name: 'Telegram', scope: 'Lets you reach your persona from your phone.', used: 'Friday', sealed: true },
    { app: 'github', name: 'GitHub', scope: 'Reads the repositories you pick. Never writes.', used: '', sealed: false },
    { app: 'notion', name: 'Notion', scope: 'Reads the pages you share with it.', used: '', sealed: false },
];

/** The apps the persona can use at this moment: connected, not paused in the Vault, and the persona not stopped. */
function appsInReach(ui: Ui): AppId[] {
    if (ui.flags.stopped === true) return [];
    return CONNECTIONS.filter((item) => (item.sealed || ui.done[`connect-${item.app}`] !== undefined) && ui.flags[`pause-${item.app}`] !== true).map(
        (item) => item.app
    );
}

function reachLine(count: number): string {
    if (count === 0) return 'No apps in reach';
    return count === 1 ? '1 app in reach' : `${count} apps in reach`;
}

function VaultPage() {
    const ui = useUi();
    const stopped = ui.flags.stopped === true;
    const connected = CONNECTIONS.filter((item) => item.sealed || ui.done[`connect-${item.app}`] !== undefined).length;
    return (
        <div className="ap-col">
            <Bar title="Vault" note={`${connected} apps connected`} />
            <div className={stopped ? 'ap-sealbar is-stopped' : 'ap-sealbar'}>
                <span className="ap-sealbar-ico">{stopped ? <Power size={17} /> : <LockKeyhole size={17} />}</span>
                <span className="ap-stack ap-stack--wrap">
                    <b>{stopped ? 'Stopped' : 'Sealed'}</b>
                    <small>
                        {stopped
                            ? 'Your persona does nothing and every key is locked until you start it again.'
                            : 'Your app keys are held inside a sealed machine on Phala Cloud. Nobody at Playdeck can read them.'}
                    </small>
                </span>
                {stopped ? (
                    <Btn onPress={() => ui.flip('stopped')}>Start again</Btn>
                ) : (
                    <Decision id="proof">
                        <Btn onPress={() => ui.check('proof', 'Checked just now. The code matches')}>Check it yourself</Btn>
                    </Decision>
                )}
            </div>
            <div className="ap-vault">
                <ul className={stopped ? 'ap-conns is-stopped' : 'ap-conns'}>
                    {CONNECTIONS.map((item) => {
                        const sealed = item.sealed || ui.done[`connect-${item.app}`] !== undefined;
                        const paused = ui.flags[`pause-${item.app}`] === true;
                        return (
                            <li key={item.app} className="ap-conn">
                                <AppTile app={item.app} size={36} />
                                <span className="ap-stack">
                                    <b>{item.name}</b>
                                    <small>{item.scope}</small>
                                </span>
                                {sealed ? (
                                    <>
                                        <span className={paused ? 'ap-sealed-tag is-paused' : 'ap-sealed-tag'}>
                                            <LockKeyhole size={12} />
                                            {paused ? 'Paused' : 'Key sealed'}
                                        </span>
                                        <time>{item.sealed ? item.used : 'Just now'}</time>
                                        <Switch id={`pause-${item.app}`} label={`${item.name} connection`} />
                                    </>
                                ) : (
                                    <>
                                        <span className="ap-conn-off">Not connected</span>
                                        <time />
                                        <Btn onPress={() => ui.decide(`connect-${item.app}`, `${item.name} connected. Key sealed`)}>Connect</Btn>
                                    </>
                                )}
                            </li>
                        );
                    })}
                </ul>
                <aside className="ap-proof">
                    <div className="ap-card ap-proof-card">
                        <h4>Proof</h4>
                        <dl className="ap-kv">
                            <div>
                                <dt>Hardware</dt>
                                <dd>Intel TDX on Phala Cloud</dd>
                            </div>
                            <div>
                                <dt>Code running</dt>
                                <dd>
                                    <code>9f3c…e21a</code>
                                    <small className="ap-good">
                                        <Check size={12} />
                                        Matches the published build
                                    </small>
                                </dd>
                            </div>
                            <div>
                                <dt>Keys go to</dt>
                                <dd>That code and nothing else</dd>
                            </div>
                        </dl>
                    </div>
                    <div className="ap-card ap-proof-card">
                        <h4>On Concordium</h4>
                        <dl className="ap-kv">
                            <div>
                                <dt>Owner</dt>
                                <dd>
                                    <code>3kBx…9fQa</code>
                                    <small className="ap-good">
                                        <Check size={12} />
                                        Identity verified
                                    </small>
                                </dd>
                            </div>
                            <div>
                                <dt>Persona</dt>
                                <dd>Registered in the Agent Registry</dd>
                            </div>
                            <div>
                                <dt>Vault key</dt>
                                <dd>Bound to you in the Key Registry</dd>
                            </div>
                        </dl>
                    </div>
                    <div className="ap-card ap-proof-card">
                        <h4>Off switch</h4>
                        <p>Revokes your persona on Concordium and locks every key, from your wallet, even if our site is down.</p>
                        <Btn kind={stopped ? 'plain' : 'danger'} onPress={() => ui.flip('stopped')}>
                            <Power size={14} />
                            {stopped ? 'Start again' : 'Seal and stop'}
                        </Btn>
                    </div>
                </aside>
            </div>
        </div>
    );
}

type ReceiptMark = { app: AppId } | { icon: LucideIcon; tone: Tone };

interface Receipt {
    time: string;
    mark: ReceiptMark;
    what: string;
    why: string;
    tone: Tone;
    hash: string;
}

// Newest first, like the ledger itself: each receipt names the one before it.
const LEDGER: { day: string; rows: Receipt[] }[] = [
    {
        day: 'Monday 16 November',
        rows: [
            { time: '16:20', mark: { icon: Coins, tone: 'plain' }, what: 'Paid Atlas 0.02 USDC for a market summary', why: 'Rule: research under 1 USDC', tone: 'plain', hash: '3be7…6ca4' },
            { time: '14:30', mark: { app: 'gmail' }, what: 'Sent Tomás Ruiz the notes from the Portside sync', why: 'You asked in chat', tone: 'ok', hash: 'd3a9…70f1' },
            { time: '13:55', mark: { icon: ShieldX, tone: 'stop' }, what: 'Refused an unknown agent', why: 'No verified owner', tone: 'stop', hash: 'c94d…1e88' },
            { time: '13:42', mark: { icon: FileText, tone: 'plain' }, what: 'Shared your public notes with Atlas', why: 'Rule: public notes are open', tone: 'plain', hash: '0a6f…b5e2' },
            { time: '11:02', mark: { icon: ShieldCheck, tone: 'plain' }, what: 'Turned down a cold sales call', why: 'Rule: no sales calls', tone: 'plain', hash: 'e2b8…04d1' },
            { time: '09:41', mark: { app: 'calendar' }, what: 'Booked Friday pricing call with Emma Clarke', why: 'You approved', tone: 'ok', hash: '51d0…3f7c' },
            { time: '08:14', mark: { app: 'gmail' }, what: 'Sent the pilot terms to Emma Clarke', why: 'You approved', tone: 'ok', hash: '7c1e…a90b' },
        ],
    },
    {
        day: 'Friday 13 November',
        rows: [
            { time: '15:30', mark: { app: 'gmail' }, what: 'Answered Lena Fischer about the guild meetup', why: 'Rule: routine replies', tone: 'plain', hash: '6f20…c7ab' },
            { time: '10:05', mark: { app: 'drive' }, what: 'Shared the Q3 freight deck with Oliver Grant', why: 'You approved', tone: 'ok', hash: 'a41c…9d02' },
        ],
    },
    {
        day: 'Thursday 12 November',
        rows: [
            { time: '17:26', mark: { icon: ShieldX, tone: 'stop' }, what: 'Refused a request to post on LinkedIn', why: 'Rule: posting is off', tone: 'stop', hash: 'f18a…2c95' },
            { time: '11:40', mark: { app: 'drive' }, what: 'Connected Google Drive, read only', why: 'You granted access', tone: 'ok', hash: '90ef…b3a6' },
            { time: '09:12', mark: { app: 'calendar' }, what: 'Moved the design review to Wednesday', why: 'Rule: resolve clashes', tone: 'plain', hash: '2d7b…41ce' },
        ],
    },
];

// Made-up block heights for the preview: the newest stored receipt sits at this block and each older one a fixed
// step below it.
const NEWEST_RECEIPT_BLOCK = 31_204_118;
const BLOCKS_BETWEEN_RECEIPTS = 1_800;

/**
 * A short stand-in for a receipt hash, the same every time for the same decision. Not a real hash.
 * FNV-1a, 32 bit: 2166136261 is its offset basis and 16777619 its prime.
 */
function shortHash(id: string): string {
    let value = 2166136261;
    for (let i = 0; i < id.length; i += 1) value = Math.imul(value ^ id.charCodeAt(i), 16777619) >>> 0;
    const hex = value.toString(16).padStart(8, '0');
    return `${hex.slice(0, 4)}…${hex.slice(4)}`;
}

const RECEIPT_FILTERS = ['all', 'you', 'rule', 'refused'] as const;
type ReceiptFilter = (typeof RECEIPT_FILTERS)[number];

function filterOf(row: Receipt): Exclude<ReceiptFilter, 'all'> {
    if (row.tone === 'stop') return 'refused';
    return row.why.startsWith('Rule') ? 'rule' : 'you';
}

function ReceiptsPage() {
    const ui = useUi();
    // What the visitor decided in this preview, newest first, written in the same form as the stored receipts.
    const fresh: Receipt[] = [...ui.order].reverse().flatMap((id) => {
        const outcome = ui.done[id];
        if (outcome === undefined || outcome.receipt === null) return [];
        return [
            {
                time: 'now',
                mark: { icon: outcome.ok ? Check : X, tone: 'plain' },
                what: outcome.receipt,
                why: outcome.ok ? 'You approved' : 'You declined',
                tone: outcome.ok ? 'ok' : 'plain',
                hash: shortHash(id),
            },
        ];
    });
    const groups = fresh.length === 0 ? LEDGER : [{ day: 'Just now, in this preview', rows: fresh }, ...LEDGER];
    const all = groups.flatMap((group) => group.rows);
    const picked = ui.picks['rec-filter'];
    const filter: ReceiptFilter = RECEIPT_FILTERS.find((value) => value === picked) ?? 'all';
    const query = (ui.picks['rec-q'] ?? '').toLowerCase();
    const matches = (row: Receipt): boolean =>
        (filter === 'all' || filterOf(row) === filter) && (query === '' || `${row.what} ${row.why}`.toLowerCase().includes(query));
    const visible = all.filter(matches);
    const selected = visible.find((row) => row.hash === ui.picks.receipt) ?? visible[0];
    const position = selected === undefined ? -1 : all.indexOf(selected);
    const previous = all[position + 1];
    const count = (wanted: Exclude<ReceiptFilter, 'all'>): number => all.filter((row) => filterOf(row) === wanted).length;

    return (
        <div className="ap-col">
            <Bar title="Receipts" note="Every permission and every action, anchored on Concordium" />
            <div className="ap-filters">
                <label className="ap-field">
                    <Search size={14} />
                    <input
                        value={ui.picks['rec-q'] ?? ''}
                        onChange={(event) => ui.pick('rec-q', event.target.value)}
                        placeholder="Search receipts"
                        aria-label="Search receipts"
                        maxLength={60}
                    />
                </label>
                <Seg
                    group="rec-filter"
                    options={[
                        { value: 'all', label: 'All', count: all.length },
                        { value: 'you', label: 'You decided', count: count('you') },
                        { value: 'rule', label: 'Your rules decided', count: count('rule') },
                        { value: 'refused', label: 'Turned away', count: count('refused') },
                    ]}
                />
            </div>
            <div className="ap-ledger">
                <div className="ap-rows">
                    {groups.map((group) => {
                        const rows = group.rows.filter(matches);
                        if (rows.length === 0) return null;
                        return (
                            <div key={group.day}>
                                <h4>{group.day}</h4>
                                {rows.map((row) => (
                                    <button
                                        key={row.hash}
                                        type="button"
                                        className={`ap-rec${row === selected ? ' is-on' : ''}${row.time === 'now' ? ' is-new' : ''}`}
                                        aria-pressed={row === selected}
                                        onClick={() => ui.pick('receipt', row.hash)}
                                    >
                                        <time>{row.time}</time>
                                        {'app' in row.mark ? (
                                            <span className="ap-rec-ico">
                                                <AppLogo app={row.mark.app} />
                                            </span>
                                        ) : (
                                            <span className={`ap-rec-ico ap-rec-ico--${row.mark.tone}`}>
                                                <row.mark.icon size={14} />
                                            </span>
                                        )}
                                        <b>{row.what}</b>
                                        <Pill tone={row.tone}>{row.why}</Pill>
                                        <code>{row.hash}</code>
                                    </button>
                                ))}
                            </div>
                        );
                    })}
                    {visible.length === 0 ? <p className="ap-empty">No receipt matches that.</p> : null}
                </div>
                {selected === undefined ? null : (
                    <aside className="ap-recside" key={selected.hash}>
                        <p className="ap-recside-top">
                            Receipt<code>{selected.hash}</code>
                        </p>
                        <p className="ap-h">{selected.what}</p>
                        <dl className="ap-kv">
                            <div>
                                <dt>Decided by</dt>
                                <dd>{selected.why}</dd>
                            </div>
                            <div>
                                <dt>When</dt>
                                <dd>{selected.time === 'now' ? 'Just now' : selected.time}</dd>
                            </div>
                            <div>
                                <dt>Previous</dt>
                                <dd>
                                    {previous === undefined ? (
                                        'The first receipt'
                                    ) : (
                                        <>
                                            <code>{previous.hash}</code>
                                            <Link2 size={12} />
                                        </>
                                    )}
                                </dd>
                            </div>
                            <div>
                                <dt>Anchored</dt>
                                <dd>
                                    {selected.time === 'now' ? (
                                        'With the next hourly anchor'
                                    ) : (
                                        <>
                                            Concordium testnet
                                            <small>Block {(NEWEST_RECEIPT_BLOCK - (position - fresh.length) * BLOCKS_BETWEEN_RECEIPTS).toLocaleString('en-US')}</small>
                                        </>
                                    )}
                                </dd>
                            </div>
                        </dl>
                        {selected.time === 'now' ? null : (
                            <Decision id={`check-${selected.hash}`}>
                                <Btn kind="primary" onPress={() => ui.check(`check-${selected.hash}`, 'The hash on chain matches')}>
                                    Check on chain
                                </Btn>
                            </Decision>
                        )}
                        <p className="ap-recside-note">Each receipt carries the hash of the one before it. Change one and every later hash breaks.</p>
                    </aside>
                )}
            </div>
        </div>
    );
}

interface Page {
    id: string;
    label: string;
    icon: LucideIcon;
    group: 'Persona' | 'You';
    View: ComponentType;
}

const PAGES: Page[] = [
    { id: 'today', group: 'Persona', label: 'Today', icon: Sun, View: TodayPage },
    { id: 'needs', group: 'Persona', label: 'Needs you', icon: Inbox, View: NeedsYouPage },
    { id: 'talks', group: 'Persona', label: 'Conversations', icon: MessagesSquare, View: TalksPage },
    { id: 'calendar', group: 'Persona', label: 'Calendar', icon: CalendarDays, View: CalendarPage },
    { id: 'network', group: 'Persona', label: 'Network', icon: Compass, View: NetworkPage },
    { id: 'teams', group: 'Persona', label: 'Teams', icon: Users, View: TeamsPage },
    { id: 'playbook', group: 'You', label: 'Playbook', icon: BookOpen, View: PlaybookPage },
    { id: 'vault', group: 'You', label: 'Vault', icon: LockKeyhole, View: VaultPage },
    { id: 'receipts', group: 'You', label: 'Receipts', icon: ReceiptText, View: ReceiptsPage },
];

const GROUPS = ['Persona', 'You'] as const;

/** On wide screens with motion allowed the frame holds still for a short stretch of scrolling, so it can be used. */
const PIN_QUERY = '(min-width: 1000px) and (min-height: 600px) and (prefers-reduced-motion: no-preference)';

// The app is drawn once, at this size, and scaled down as a whole to fit the screen. It looks the same on a phone
// as on a desktop, only smaller, the way a screenshot would.
const FRAME_WIDTH = 1220;
const FRAME_HEIGHT = 720;
/** What the pinned stage keeps free around the frame: the site header above it and some air above and below. */
const STAGE_MARGIN = 120;

const NETWORK_PAGE = PAGES.findIndex((item) => item.id === 'network');

interface Toast {
    text: string;
    ok: boolean;
    /** Whether what was done left a receipt. */
    receipt: boolean;
    turn: number;
}

/**
 * The app, working in miniature: every page opens from the sidebar and every button, switch and box does what it
 * says, with the result showing on the other pages too. Nothing is sent anywhere. The people and data are made up.
 */
export function AppPreview() {
    const track = useRef<HTMLDivElement>(null);
    const timers = useRef<number[]>([]);
    const turns = useRef(0);
    const [index, setIndex] = useState(0);
    const [pinned, setPinned] = useState(false);
    const [query, setQuery] = useState('');
    const [done, setDone] = useState<Record<string, Outcome>>({});
    const [order, setOrder] = useState<string[]>([]);
    const [flags, setFlags] = useState<Record<string, boolean>>({});
    const [picks, setPicks] = useState<Record<string, string>>({});
    const [chat, setChat] = useState<ChatLine[]>([]);
    const [posts, setPosts] = useState<TeamPost[]>([]);
    const [toast, setToast] = useState<Toast | null>(null);

    useEffect(() => {
        const pending = timers.current;
        return () => pending.forEach((timer) => window.clearTimeout(timer));
    }, []);

    useEffect(() => {
        const media = window.matchMedia(PIN_QUERY);
        const sync = (): void => setPinned(media.matches);
        sync();
        media.addEventListener('change', sync);
        return () => media.removeEventListener('change', sync);
    }, []);

    useEffect(() => {
        const element = track.current;
        if (element === null) return;

        let frame = 0;
        const fit = (): void => {
            frame = 0;
            const byWidth = element.clientWidth / FRAME_WIDTH;
            // The pinned stage is one screen tall, so there the frame also has to fit the height.
            const byHeight = pinned ? (window.innerHeight - STAGE_MARGIN) / FRAME_HEIGHT : 1;
            element.style.setProperty('--fit', Math.min(1, byWidth, byHeight).toFixed(4));
        };
        // Setting --fit changes this element's own height. Doing that inside the observer's callback makes the
        // browser report a resize loop, so the write waits for the next frame.
        const schedule = (): void => {
            if (frame === 0) frame = requestAnimationFrame(fit);
        };
        const observer = new ResizeObserver(schedule);
        observer.observe(element);
        window.addEventListener('resize', schedule);
        fit();
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', schedule);
            if (frame !== 0) cancelAnimationFrame(frame);
        };
    }, [pinned]);

    useEffect(() => {
        const element = track.current;
        if (element === null || !pinned) return;

        let frame = 0;
        const apply = (): void => {
            frame = 0;
            // 0 while the frame is still below the fold, 1 once its track reaches the top and it pins.
            const enter = Math.min(Math.max(1 - element.getBoundingClientRect().top / window.innerHeight, 0), 1);
            element.style.setProperty('--enter', enter.toFixed(3));
        };
        const schedule = (): void => {
            if (frame === 0) frame = requestAnimationFrame(apply);
        };
        window.addEventListener('scroll', schedule, { passive: true });
        window.addEventListener('resize', schedule);
        apply();
        return () => {
            window.removeEventListener('scroll', schedule);
            window.removeEventListener('resize', schedule);
            if (frame !== 0) cancelAnimationFrame(frame);
        };
    }, [pinned]);

    const ui = useMemo<Ui>(() => {
        const later = (run: () => void, ms: number): void => {
            timers.current.push(window.setTimeout(run, ms));
        };
        const confirm = (text: string, ok: boolean, receipt: boolean): void => {
            turns.current += 1;
            const turn = turns.current;
            setToast({ text, ok, receipt, turn });
            // A newer confirmation replaces this one, and then this timer must leave the newer one alone.
            later(() => setToast((current) => (current?.turn === turn ? null : current)), TOAST_MS);
        };
        return {
            done,
            order,
            flags,
            picks,
            chat,
            posts,
            decide(id, text, more = {}) {
                const ok = more.ok ?? true;
                setDone((current) => ({ ...current, [id]: { text, ok, receipt: more.receipt ?? text } }));
                setOrder((current) => (current.includes(id) ? current : [...current, id]));
                confirm(text, ok, true);
            },
            check(id, text) {
                setDone((current) => ({ ...current, [id]: { text, ok: true, receipt: null } }));
                confirm(text, true, false);
            },
            flip(id) {
                setFlags((current) => ({ ...current, [id]: current[id] !== true }));
            },
            pick(group, value) {
                setPicks((current) => ({ ...current, [group]: value }));
            },
            say(text) {
                setChat((current) => [...current, { mine: true, text }]);
                later(() => setChat((current) => [...current, { mine: false, text: replyTo(text) }]), REPLY_DELAY_MS);
            },
            post(team, text) {
                setPosts((current) => [...current, { team, text }]);
            },
        };
    }, [done, order, flags, picks, chat, posts]);

    const wanted = query.trim().toLowerCase();
    const listed = PAGES.filter((item) => item.label.toLowerCase().includes(wanted));

    // A page's name opens that page. Anything else is looked up among the people in the network.
    function search(): void {
        if (wanted === '') return;
        const first = listed[0];
        if (first === undefined) {
            setPicks((current) => ({ ...current, circle: 'all', 'net-q': query.trim() }));
            setIndex(NETWORK_PAGE);
        } else {
            setIndex(PAGES.indexOf(first));
        }
        setQuery('');
    }

    const badges: Record<string, number> = {
        needs: QUEUE_ITEMS.filter((item) => done[item.id] === undefined).length,
        calendar: PROPOSALS.filter((id) => done[id] === undefined).length,
        receipts: order.length,
    };

    const page = PAGES[index] ?? PAGES[0];
    if (page === undefined) return null;
    const View = page.View;

    return (
        <UiContext.Provider value={ui}>
            <div ref={track} className={pinned ? 'ap-track is-pinned' : 'ap-track'}>
                <div className="ap-stage">
                    <div className="ap-fit">
                        <div className="ap" role="group" aria-label="The Playdeck app, in a working preview">
                            <nav className="ap-side" aria-label="App preview pages">
                                <p className="ap-brand">
                                    <Mark size={24} />
                                    playdeck
                                </p>
                                <form
                                    role="search"
                                    onSubmit={(event) => {
                                        event.preventDefault();
                                        search();
                                    }}
                                >
                                    <label className="ap-search">
                                        <Search size={14} />
                                        <input
                                            value={query}
                                            onChange={(event) => setQuery(event.target.value)}
                                            placeholder="Search"
                                            aria-label="Search pages and people"
                                            maxLength={40}
                                        />
                                    </label>
                                </form>
                                {GROUPS.map((group) => {
                                    const items = listed.filter((item) => item.group === group);
                                    if (items.length === 0) return null;
                                    return (
                                        <div key={group} className="ap-group">
                                            <p>{group}</p>
                                            <ul>
                                                {items.map((item) => {
                                                    const position = PAGES.indexOf(item);
                                                    const badge = badges[item.id] ?? 0;
                                                    return (
                                                        <li key={item.id}>
                                                            <button
                                                                type="button"
                                                                className={position === index ? 'ap-nav is-on' : 'ap-nav'}
                                                                aria-current={position === index ? 'page' : undefined}
                                                                onClick={() => setIndex(position)}
                                                            >
                                                                <item.icon size={16} />
                                                                <span>{item.label}</span>
                                                                {/* Keyed by its number, so the count pops each time it changes. */}
                                                                {badge === 0 ? null : (
                                                                    <b key={badge} className={item.id === 'receipts' ? 'is-quiet' : undefined}>
                                                                        {badge}
                                                                    </b>
                                                                )}
                                                            </button>
                                                        </li>
                                                    );
                                                })}
                                            </ul>
                                        </div>
                                    );
                                })}
                                {listed.length === 0 ? (
                                    <button type="button" className="ap-nav ap-find" onClick={search}>
                                        <Search size={16} />
                                        <span>Find “{query.trim()}” in Network</span>
                                    </button>
                                ) : null}
                                <div className="ap-me" aria-hidden="true">
                                    <Face who="ava" size={30} />
                                    <span className="ap-stack">
                                        <b>Ava Lindqvist</b>
                                        <small>
                                            <BadgeCheck size={12} />
                                            Verified by Concordium
                                        </small>
                                    </span>
                                </div>
                            </nav>
                            <div className="ap-main" key={page.id}>
                                <View />
                            </div>
                            {toast === null ? null : (
                                <p className={toast.ok ? 'ap-toast' : 'ap-toast ap-toast--no'} key={toast.turn} role="status">
                                    {toast.ok ? <Check size={14} /> : <X size={14} />}
                                    {toast.text}
                                    {toast.receipt ? <small>Receipt written</small> : null}
                                </p>
                            )}
                        </div>
                    </div>
                    {/* On a small screen the frame's own sidebar is too small to tap, so the pages are also listed here. */}
                    <div className="ap-tabs">
                        {PAGES.map((item, position) => (
                            <button
                                key={item.id}
                                type="button"
                                className={position === index ? 'is-on' : undefined}
                                aria-current={position === index ? 'page' : undefined}
                                onClick={() => setIndex(position)}
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>
                </div>
            </div>
        </UiContext.Provider>
    );
}
