'use client';

import { useState } from 'react';

import {
    BookOpen,
    Building2,
    CalendarDays,
    Check,
    CheckCheck,
    ChevronRight,
    Hourglass,
    LayoutGrid,
    ReceiptText,
    RefreshCw,
    Search,
    Sparkles,
    Video,
    X,
    type IconComponent,
} from '@/app/components/icons';

import type { AppId } from '../Pictures';
import {
    CONNECTED_APPS,
    MEETING_REQUESTS,
    PEOPLE,
    QUEUE,
    QUEUE_ITEMS,
    RECEIPTS,
    TODOS,
    queueItem,
    replyTo,
    type PageId,
    type PersonKey,
    type QueueItem,
    type QueueMark,
    type ToneName,
} from './data';
import {
    AppTile,
    Btn,
    ChatBox,
    Decision,
    Face,
    Heading,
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

function QueueMarkOf({ mark, size }: { mark: QueueMark; size: 32 | 36 }) {
    return 'person' in mark ? <Face who={mark.person} size={size} /> : <AppTile app={mark.app} size={size} />;
}

/** The two buttons of a waiting item, or what was decided. The same on every page the item appears on. */
function QueueButtons({ item }: { item: QueueItem }) {
    const ui = useUi();
    return (
        <Decision id={item.id}>
            <Btn onPress={() => ui.decide(item.id, item.noDone, false)}>{item.no}</Btn>
            <Btn kind="main" onPress={() => ui.decide(item.id, item.yesDone)}>
                {item.yes}
            </Btn>
        </Decision>
    );
}

function appsInReach(ui: Ui): AppId[] {
    return CONNECTED_APPS.filter((entry) => ui.flags[`off-${entry.app}`] !== true).map((entry) => entry.app);
}

/** The newest things the agent did: what the visitor just decided first, then the day's own record. */
function recentActivity(ui: Ui): { id: string; time: string; text: string; app: AppId | null }[] {
    const mine = [...ui.order].reverse().map((id) => ({ id, time: 'Now', text: ui.done[id]?.text ?? '', app: null }));
    return [...mine, ...RECEIPTS].slice(0, 3);
}

const TODAY_ASKS = ['What needs me today?', 'What did you do overnight?', 'Is my vault sealed?'];

const QUICK_ACTIONS: { page: PageId; label: string; icon: IconComponent; tone: ToneName }[] = [
    { page: 'calendar', label: 'Calendar', icon: CalendarDays, tone: 'green' },
    { page: 'receipts', label: 'Receipts', icon: ReceiptText, tone: 'violet' },
    { page: 'playbook', label: 'Playbook', icon: BookOpen, tone: 'teal' },
];

export function TodayPage() {
    const ui = useUi();
    const waiting = QUEUE_ITEMS.filter((item) => ui.done[item.id] === undefined);
    const lines = ui.chats.today ?? [];
    const apps = appsInReach(ui);
    const accepted = MEETING_REQUESTS.filter((id) => ui.done[id]?.ok === true).length;
    const stats: { icon: IconComponent; label: string; value: number }[] = [
        { icon: CheckCheck, label: 'Handled', value: RECEIPTS.filter((row) => row.day === 'Today' && row.kind === 'rules').length },
        // Two meetings are already on the calendar before the visitor accepts any.
        { icon: CalendarDays, label: 'Meetings', value: 2 + accepted },
        { icon: Hourglass, label: 'Waiting', value: waiting.length },
        { icon: ReceiptText, label: 'Receipts', value: RECEIPTS.length + ui.order.length },
        { icon: LayoutGrid, label: 'Apps', value: apps.length },
    ];
    const ask = (text: string): void => ui.say('today', text, replyTo(text));

    return (
        <>
            <PageHead page="today" />
            <div className="ap-today">
                <div className="ap-today-main">
                    <p className="ap-today-line">
                        <Sparkles size={16} />
                        Your agent is working. Only the important things come to you.
                    </p>
                    <ul className="ap-stats">
                        {stats.map((stat) => (
                            <li key={stat.label}>
                                <stat.icon size={18} />
                                <span>{stat.label}</span>
                                {/* Keyed by its number, so the tile marks the change when a decision moves it. */}
                                <b key={stat.value}>{stat.value}</b>
                            </li>
                        ))}
                    </ul>
                    <div className="ap-chat">
                        <div className="ap-thread">
                            <p className="ap-bubble">
                                Good morning, Alex. Overnight I filed three newsletters, shared the project overview with Lumen
                                Studio and turned one request away. A reply to Dana is drafted and waits for you.
                            </p>
                            {lines.map((line, position) => (
                                <p key={position} className={line.mine ? 'ap-bubble ap-bubble--mine' : 'ap-bubble'}>
                                    {line.text}
                                </p>
                            ))}
                        </div>
                        {lines.length === 0 ? (
                            <div className="ap-asks">
                                {TODAY_ASKS.map((text) => (
                                    <button key={text} type="button" onClick={() => ask(text)}>
                                        {text}
                                    </button>
                                ))}
                            </div>
                        ) : null}
                        <ChatBox today placeholder="Ask your agent, or give it something to do" onSend={ask} />
                    </div>
                </div>
                <aside className="ap-today-side">
                    <section className="ap-card">
                        <header>
                            <h4>Needs you</h4>
                            <Pill tone={waiting.length === 0 ? 'ok' : 'plain'}>
                                {waiting.length === 0 ? 'All clear' : `${waiting.length} waiting`}
                            </Pill>
                        </header>
                        {waiting.length === 0 ? <p className="ap-card-empty">Nothing waits for you. Your agent asks when something does.</p> : null}
                        <ul className="ap-rows">
                            {waiting.slice(0, 2).map((item) => (
                                <li key={item.id}>
                                    <QueueMarkOf mark={item.mark} size={32} />
                                    <span className="ap-row-words">
                                        <b>{item.title}</b>
                                        <small>{item.note}</small>
                                    </span>
                                    <Btn onPress={() => ui.open(MEETING_REQUESTS.includes(item.id) ? 'calendar' : 'needs')}>
                                        {MEETING_REQUESTS.includes(item.id) ? 'Pick a time' : 'Review'}
                                    </Btn>
                                </li>
                            ))}
                        </ul>
                        {waiting.length > 2 ? <LinkBtn onPress={() => ui.open('needs')}>{waiting.length - 2} more in Needs you</LinkBtn> : null}
                    </section>
                    <section className="ap-card">
                        <header>
                            <h4>Agent status</h4>
                        </header>
                        <dl className="ap-facts">
                            <div>
                                <dt>Active now</dt>
                                <dd>Last record {RECEIPTS[0]?.time}</dd>
                            </div>
                            <div>
                                <dt>Verified owner</dt>
                                <dd>Concordium test network</dd>
                            </div>
                            <div>
                                <dt>Public page</dt>
                                <dd>
                                    <Pill tone="ok">Live</Pill>
                                </dd>
                            </div>
                            <div>
                                <dt>Apps in reach</dt>
                                <dd className="ap-logos">
                                    {apps.length === 0 ? 'None' : apps.map((app) => <AppTile key={app} app={app} size={24} />)}
                                </dd>
                            </div>
                            <div>
                                <dt>Vault</dt>
                                <dd>Not sealed yet</dd>
                            </div>
                        </dl>
                    </section>
                    <section className="ap-card">
                        <header>
                            <h4>Recent activity</h4>
                            <LinkBtn onPress={() => ui.open('receipts')}>All receipts</LinkBtn>
                        </header>
                        <ul className="ap-feed">
                            {recentActivity(ui).map((row) => (
                                <li key={row.id}>
                                    <button type="button" onClick={() => ui.open('receipts', { receipt: row.id })}>
                                        {row.app === null ? <ToneTile tone="violet" icon={ReceiptText} size={24} /> : <AppTile app={row.app} size={24} />}
                                        <time>{row.time}</time>
                                        <span>{row.text}</span>
                                        <ChevronRight size={14} />
                                    </button>
                                </li>
                            ))}
                        </ul>
                    </section>
                    <section className="ap-card">
                        <header>
                            <h4>Quick actions</h4>
                        </header>
                        <div className="ap-quick">
                            {QUICK_ACTIONS.map((action) => (
                                <button key={action.page} type="button" onClick={() => ui.open(action.page)}>
                                    <ToneTile tone={action.tone} icon={action.icon} size={28} />
                                    {action.label}
                                </button>
                            ))}
                        </div>
                    </section>
                </aside>
            </div>
        </>
    );
}

export function NeedsYouPage() {
    const ui = useUi();
    const waiting = QUEUE_ITEMS.filter((item) => ui.done[item.id] === undefined);
    const openTodos = TODOS.filter((todo) => ui.flags[todo.id] !== true);
    const view = ui.picks.needs ?? 'queue';
    const first = waiting[0];

    return (
        <>
            <PageHead page="needs">
                <Seg
                    group="needs"
                    options={[
                        { value: 'queue', label: 'Needs you', count: waiting.length },
                        { value: 'todos', label: 'To-dos', count: openTodos.length },
                    ]}
                />
                <Btn onPress={() => ui.tell('Up to date')}>
                    <RefreshCw size={14} />
                    Refresh
                </Btn>
            </PageHead>
            <div className="ap-split">
                {view === 'todos' ? (
                    <div className="ap-col">
                        <Heading count={openTodos.length}>To-dos</Heading>
                        <ul className="ap-list">
                            {TODOS.map((todo) => (
                                <li key={todo.id} className="ap-item">
                                    <Tick id={todo.id}>{todo.text}</Tick>
                                    <small className="ap-item-when">{todo.from}</small>
                                </li>
                            ))}
                        </ul>
                    </div>
                ) : (
                    <div className="ap-col">
                        {QUEUE.map((section) => (
                            <section key={section.title} className="ap-sec">
                                <Heading count={section.items.filter((item) => ui.done[item.id] === undefined).length}>{section.title}</Heading>
                                <ul className="ap-list">
                                    {section.items.map((item) => (
                                        <li key={item.id} className="ap-item">
                                            <QueueMarkOf mark={item.mark} size={36} />
                                            <span className="ap-row-words">
                                                <b>
                                                    {item.title}
                                                    <Pill>{item.tag}</Pill>
                                                </b>
                                                <small>{item.note}</small>
                                            </span>
                                            <small className="ap-item-when">{item.when}</small>
                                            <QueueButtons item={item} />
                                        </li>
                                    ))}
                                </ul>
                            </section>
                        ))}
                    </div>
                )}
                <aside className="ap-col">
                    <Panel title="This page keeps itself up to date" note="New requests arrive here as your agent meets them. Nothing leaves your account until you answer." />
                    <Panel title="Where to start">
                        {first === undefined ? (
                            <p className="ap-panel-note">Nothing waits for you. Your agent asks when something does.</p>
                        ) : (
                            <div className="ap-white ap-start">
                                <QueueMarkOf mark={first.mark} size={32} />
                                <span className="ap-row-words">
                                    <b>{first.title}</b>
                                    <small>It has waited the longest.</small>
                                </span>
                            </div>
                        )}
                    </Panel>
                </aside>
            </div>
        </>
    );
}

interface Line {
    /** Who wrote it. Null is the owner, or the owner's agent in the agents' view. */
    from: string | null;
    text: string;
}

interface Talk {
    id: string;
    who: PersonKey | null;
    name: string;
    state: string;
    tone: PillTone;
    last: string;
    people: Line[];
    agents: Line[];
}

const TALKS: Talk[] = [
    {
        id: 'clara',
        who: 'clara',
        name: 'Clara Jensen',
        state: 'Confirmed',
        tone: 'ok',
        last: 'Thursday at three works.',
        people: [
            { from: 'Clara', text: 'Thursday at three works for the pilot review. Can you bring the numbers?' },
            { from: null, text: 'Yes. I will send them the day before.' },
        ],
        agents: [
            { from: null, text: 'Alex is free on Thursday 10 December, 15:00 to 15:30. A video call?' },
            { from: 'Clara’s agent', text: 'Clara accepts. Thursday 15:00, video call.' },
        ],
    },
    {
        id: 'tom',
        who: 'tom',
        name: 'Tom Becker',
        state: 'Needs you',
        tone: 'wait',
        last: 'Could we do Wednesday at two?',
        people: [{ from: 'Tom', text: 'Tuesday is gone on my side. Could we do Wednesday at two instead?' }],
        agents: [
            { from: null, text: 'Alex offered Tuesday 8 December, 10:00 to 10:30.' },
            { from: 'Tom’s agent', text: 'Tom cannot do Tuesday. He suggests Wednesday 9 December, 14:00 to 14:30.' },
            { from: null, text: 'Alex’s calendar is free then. I have asked Alex.' },
        ],
    },
    {
        id: 'maya',
        who: 'maya',
        name: 'Maya Lind',
        state: 'Agents talking',
        tone: 'plain',
        last: 'Thanks for the introduction.',
        people: [{ from: null, text: 'Thanks for the introduction. I would be glad to talk.' }],
        agents: [
            { from: 'Maya’s agent', text: 'Maya would like a first call. Is Friday morning open?' },
            { from: null, text: 'Friday 11 December, 11:00 to 11:30 is free. I have asked Alex.' },
        ],
    },
    {
        id: 'lumen',
        who: null,
        name: 'Lumen Studio',
        state: 'Waiting for them',
        tone: 'quiet',
        last: 'I sent the project overview.',
        people: [{ from: null, text: 'I sent the project overview. Tell me if anything is missing.' }],
        agents: [{ from: null, text: 'Shared “Project overview” with Lumen Studio, view only.' }],
    },
    {
        id: 'dana',
        who: 'dana',
        name: 'Dana',
        state: 'Draft waiting',
        tone: 'wait',
        last: 'Can we settle the launch date?',
        people: [{ from: 'Dana', text: 'Can we settle the launch date this week?' }],
        agents: [],
    },
];

/** The waiting item that belongs to a thread, by the thread's id. */
const WAITING_IN_TALK: Record<string, string> = { tom: 'meet-tom', maya: 'meet-maya', dana: 'draft-dana' };

function TalkMark({ talk, size }: { talk: Talk; size: 32 | 36 }) {
    return talk.who === null ? <ToneTile tone="blue" icon={Building2} size={size} /> : <Face who={talk.who} size={size} />;
}

/** What hangs under a thread: the meeting it led to, or the draft that waits. Only some threads have one. */
function TalkCard({ talk }: { talk: Talk }) {
    const ui = useUi();
    if (talk.id === 'clara') {
        return (
            <div className="ap-white ap-meet">
                <span className="ap-row-words">
                    <b>Pilot review</b>
                    <small>Thursday 10 December, 15:00 to 15:30, video call</small>
                </span>
                {ui.done['cancel-pilot'] === undefined ? <Pill tone="ok">On your calendar</Pill> : null}
                <Decision id="cancel-pilot">
                    <Btn onPress={() => ui.decide('cancel-pilot', 'Pilot review cancelled', false)}>Cancel meeting</Btn>
                </Decision>
            </div>
        );
    }
    const waiting = WAITING_IN_TALK[talk.id];
    if (waiting === undefined) return null;
    const item = queueItem(waiting);
    return (
        <div className="ap-white ap-meet">
            <span className="ap-row-words">
                <b>{item.title}</b>
                <small>{item.note}</small>
            </span>
            <QueueButtons item={item} />
        </div>
    );
}

export function ConversationsPage() {
    const ui = useUi();
    const [query, setQuery] = useState('');
    const wanted = query.trim().toLowerCase();
    const listed = TALKS.filter((talk) => talk.name.toLowerCase().includes(wanted));
    const talk = TALKS.find((entry) => entry.id === ui.picks.talk) ?? TALKS[0];
    if (talk === undefined) return null;
    const view = ui.picks['talk-view'] ?? 'people';
    const typed = ui.chats[`talk-${talk.id}`] ?? [];
    const lines = view === 'people' ? talk.people : talk.agents;
    const request = queueItem('conn-noah');

    return (
        <>
            <PageHead page="conversations" />
            <div className="ap-talks">
                <div className="ap-talks-list">
                    <label className="ap-field">
                        <Search size={14} />
                        <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search conversations" aria-label="Search conversations" maxLength={40} />
                    </label>
                    <Heading count={ui.done[request.id] === undefined ? 1 : 0}>Requests</Heading>
                    <div className="ap-item ap-item--tight">
                        <Face who="noah" size={36} />
                        <span className="ap-row-words">
                            <b>{PEOPLE.noah.name}</b>
                            <small>{PEOPLE.noah.role}</small>
                        </span>
                        <Decision id={request.id}>
                            <button type="button" className="ap-round" aria-label="Decline the request" onClick={() => ui.decide(request.id, request.noDone, false)}>
                                <X size={14} />
                            </button>
                            <button type="button" className="ap-round ap-round--yes" aria-label="Accept the request" onClick={() => ui.decide(request.id, request.yesDone)}>
                                <Check size={14} />
                            </button>
                        </Decision>
                    </div>
                    <Heading count={listed.length}>Conversations</Heading>
                    <ul className="ap-list">
                        {listed.map((entry) => (
                            <li key={entry.id}>
                                <button
                                    type="button"
                                    className={entry.id === talk.id ? 'ap-item ap-item--tight is-on' : 'ap-item ap-item--tight'}
                                    aria-pressed={entry.id === talk.id}
                                    onClick={() => ui.pick('talk', entry.id)}
                                >
                                    <TalkMark talk={entry} size={36} />
                                    <span className="ap-row-words">
                                        <b>{entry.name}</b>
                                        <small>{entry.last}</small>
                                    </span>
                                    <Pill tone={entry.tone}>{entry.state}</Pill>
                                </button>
                            </li>
                        ))}
                    </ul>
                    {listed.length === 0 ? <p className="ap-panel-note">No conversation with that name.</p> : null}
                </div>
                <div className="ap-talk">
                    <header className="ap-talk-head">
                        <TalkMark talk={talk} size={36} />
                        <h4 className="ap-h">{talk.name}</h4>
                        <Pill tone={talk.tone}>{talk.state}</Pill>
                        <span className="ap-push" />
                        <span className="ap-switch-label">
                            Agent replies
                            <Switch id={`talk-quiet-${talk.id}`} label={`Let your agent reply to ${talk.name}`} />
                        </span>
                    </header>
                    <Seg
                        group="talk-view"
                        wide
                        options={[
                            { value: 'people', label: 'Between you two' },
                            { value: 'agents', label: 'Between the agents' },
                        ]}
                    />
                    <div className="ap-thread">
                        {lines.length === 0 ? <p className="ap-panel-note">The two agents have not spoken in this thread.</p> : null}
                        {lines.map((line, position) => (
                            <p key={position} className={line.from === null ? 'ap-bubble ap-bubble--mine' : 'ap-bubble'}>
                                <small>{line.from ?? (view === 'people' ? 'You' : 'Your agent')}</small>
                                {line.text}
                            </p>
                        ))}
                        {view === 'people'
                            ? typed.map((line, position) => (
                                  <p key={position} className="ap-bubble ap-bubble--mine">
                                      <small>You, not sent</small>
                                      {line.text}
                                  </p>
                              ))
                            : null}
                        <TalkCard talk={talk} />
                    </div>
                    <ChatBox placeholder={`Write to ${talk.name}`} onSend={(text) => ui.say(`talk-${talk.id}`, text)} />
                </div>
            </div>
        </>
    );
}

interface Meeting {
    /** The waiting item this meeting is, when the visitor still has to answer it. */
    id: string;
    state: string;
    title: string;
    date: string;
    note: string;
    talk: string;
}

const MEETINGS_FOR_YOU: Meeting[] = [
    { id: 'meet-tom', state: 'Counter offer', title: 'Call with Tom Becker', date: 'Wednesday 9 December, 14:00 to 14:30', note: 'Tom could not do Tuesday and suggested this time. Your calendar is free.', talk: 'tom' },
    { id: 'meet-maya', state: 'Proposal', title: 'Intro with Maya Lind', date: 'Friday 11 December, 11:00 to 11:30', note: 'Her agent proposed it after your thanks for the introduction.', talk: 'maya' },
];

const MEETINGS_FOR_THEM: Meeting[] = [
    { id: 'wait-dana', state: 'Offered', title: 'Design sync with Dana', date: 'Thursday 10 December, 10:00 to 10:30', note: 'Offered yesterday. Dana has not answered yet.', talk: 'dana' },
    { id: 'wait-lumen', state: 'Offered', title: 'Walk-through with Lumen Studio', date: 'Tuesday 15 December, 10:00 to 10:45', note: 'Their agent is checking who can join.', talk: 'lumen' },
];

interface Booked {
    id: string;
    day: string;
    date: string;
    title: string;
    time: string;
}

/** What is on the calendar: the two fixed meetings, then whatever the visitor has accepted, in date order. */
function bookedMeetings(ui: Ui): Booked[] {
    const rows: (Booked | null)[] = [
        ui.done['meet-tom']?.ok === true ? { id: 'meet-tom', day: 'Wed', date: '9', title: 'Call with Tom Becker', time: '14:00 to 14:30' } : null,
        ui.done['cancel-pilot'] === undefined ? { id: 'pilot', day: 'Thu', date: '10', title: 'Pilot review with Clara Jensen', time: '15:00 to 15:30' } : null,
        ui.done['meet-maya']?.ok === true ? { id: 'meet-maya', day: 'Fri', date: '11', title: 'Intro with Maya Lind', time: '11:00 to 11:30' } : null,
        ui.done['cal-launch']?.ok === true ? { id: 'cal-launch', day: 'Fri', date: '11', title: 'Launch plan review', time: '14:00 to 14:30' } : null,
        { id: 'lumen', day: 'Mon', date: '14', title: 'Quarterly check-in with Lumen Studio', time: '16:00 to 16:45' },
    ];
    return rows.filter((row): row is Booked => row !== null);
}

function MeetingCard({ meeting, mine }: { meeting: Meeting; mine: boolean }) {
    const ui = useUi();
    return (
        <li className="ap-panel ap-meetcard">
            <Pill tone={mine ? 'wait' : 'quiet'}>{meeting.state}</Pill>
            <h5>{meeting.title}</h5>
            <p className="ap-meetcard-line">
                <CalendarDays size={14} />
                {meeting.date}
            </p>
            <p className="ap-meetcard-line">
                <Video size={14} />
                Video call
            </p>
            <p className="ap-panel-note">{meeting.note}</p>
            <footer>
                <LinkBtn onPress={() => ui.open('conversations', { talk: meeting.talk, 'talk-view': 'agents' })}>Open thread</LinkBtn>
                {mine ? <QueueButtons item={queueItem(meeting.id)} /> : null}
            </footer>
        </li>
    );
}

export function CalendarPage() {
    const ui = useUi();
    const unanswered = MEETINGS_FOR_YOU.filter((meeting) => ui.done[meeting.id] === undefined).length;
    const booked = bookedMeetings(ui);

    return (
        <>
            <PageHead page="calendar">
                <Pill tone={unanswered === 0 ? 'ok' : 'wait'}>{unanswered === 0 ? 'Nothing waits for you' : `${unanswered} need your reply`}</Pill>
                <Pill tone="quiet">{MEETINGS_FOR_THEM.length} waiting on others</Pill>
            </PageHead>
            <div className="ap-cal">
                <section className="ap-sec">
                    <Heading count={unanswered}>Needs you</Heading>
                    <ul className="ap-stack">
                        {MEETINGS_FOR_YOU.map((meeting) => (
                            <MeetingCard key={meeting.id} meeting={meeting} mine />
                        ))}
                    </ul>
                </section>
                <section className="ap-sec">
                    <Heading count={MEETINGS_FOR_THEM.length}>Waiting on them</Heading>
                    <ul className="ap-stack">
                        {MEETINGS_FOR_THEM.map((meeting) => (
                            <MeetingCard key={meeting.id} meeting={meeting} mine={false} />
                        ))}
                    </ul>
                </section>
                <section className="ap-sec">
                    <Heading count={booked.length}>On your calendar</Heading>
                    <ul className="ap-panel ap-booked">
                        {booked.map((row) => (
                            <li key={row.id} className="ap-white">
                                <span className="ap-date">
                                    <small>{row.day}</small>
                                    <b>{row.date}</b>
                                </span>
                                <span className="ap-row-words">
                                    <b>{row.title}</b>
                                    <small>{row.time}, video call</small>
                                </span>
                            </li>
                        ))}
                    </ul>
                </section>
            </div>
        </>
    );
}
