import { AppWindow, Bot, Brain, LockKeyhole, Network, PenLine, Plug, ShieldCheck, UserRound, type LucideIcon } from 'lucide-react';

import { STACK, STATES, type BuildState } from '@/lib/product';

import { Diagram, Notes, type Note } from './parts';

// One fixed drawing, 640 units wide, that the stylesheet scales as a whole: on a phone it shrinks rather than
// rearranging, so the picture is the same on every screen. Text is sized for the phone end of that range.
const WIDTH = 640;
const HEIGHT = 800;

const TITLE_Y = 31;
const CODE_Y = 52;
const LINE = 20;
const PILL_H = 22;
const PILL_GAP = 6;
const PAD = 14;

const PILL_CLASS: Record<BuildState, string> = {
    Live: 'arch-pill arch-pill--live',
    Built: 'arch-pill arch-pill--built',
    'In build': 'arch-pill arch-pill--build',
    Designed: 'arch-pill',
};

interface PillProps {
    x: number;
    y: number;
    state: BuildState;
    /** Names the part when one box carries the states of several. */
    label?: string;
}

// An estimate of a pill's width from its text at the pill's size; a little too wide only adds padding.
function pillWidth(text: string) {
    return text.length * 7.2 + 20;
}

function Pill({ x, y, state, label }: PillProps) {
    const text = label === undefined ? state : `${label}: ${state}`;
    const width = pillWidth(text);
    return (
        <g className={PILL_CLASS[state]}>
            <rect x={x} y={y} width={width} height={PILL_H} rx={PILL_H / 2} />
            <text x={x + width / 2} y={y + 15.5} textAnchor="middle">
                {text}
            </text>
        </g>
    );
}

interface BoxProps {
    x: number;
    y: number;
    w: number;
    h: number;
    Icon: LucideIcon;
    title: string;
    /** The project or standard behind the box, set in the code face under the title. */
    code?: string;
    lines: string[];
    tone?: 'plain' | 'ink' | 'vault';
    pills?: Omit<PillProps, 'x' | 'y'>[];
}

/** One box: an icon and a title, an optional code line, a few lines of text, and its states stacked at the foot. */
function Box({ x, y, w, h, Icon, title, code, lines, tone = 'plain', pills = [] }: BoxProps) {
    const firstLine = code === undefined ? 57 : 78;
    return (
        <g className={`arch-box arch-box--${tone}`}>
            <rect x={x} y={y} width={w} height={h} rx={14} />
            <Icon x={x + PAD} y={y + 15} width={18} height={18} strokeWidth={2.2} aria-hidden="true" className="arch-icon" />
            <text x={x + PAD + 26} y={y + TITLE_Y} className="arch-title">
                {title}
            </text>
            {code === undefined ? null : (
                <text x={x + PAD} y={y + CODE_Y} className="arch-code">
                    {code}
                </text>
            )}
            <text className="arch-text">
                {lines.map((line, index) => (
                    <tspan key={line} x={x + PAD} y={y + firstLine + index * LINE}>
                        {line}
                    </tspan>
                ))}
            </text>
            {pills.map((pill, index) => (
                <Pill
                    key={pill.label ?? pill.state}
                    x={x + PAD}
                    y={y + h - 12 - (pills.length - index) * PILL_H - (pills.length - 1 - index) * PILL_GAP}
                    {...pill}
                />
            ))}
        </g>
    );
}

interface ArrowProps {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    both?: boolean;
    /** Dashed: the link is designed and not built yet. */
    dashed?: boolean;
}

/** A straight arrow along one axis, its head drawn by hand so the drawing needs no marker ids. */
function Arrow({ x1, y1, x2, y2, both = false, dashed = false }: ArrowProps) {
    const head = (tipX: number, tipY: number, fromX: number, fromY: number) => {
        const dx = Math.sign(tipX - fromX);
        const dy = Math.sign(tipY - fromY);
        // Two short strokes back from the tip, at right angles to each other.
        return `M${tipX - 6 * dx - 5 * dy} ${tipY - 6 * dy - 5 * dx}L${tipX} ${tipY}L${tipX - 6 * dx + 5 * dy} ${tipY - 6 * dy + 5 * dx}`;
    };
    return (
        <g className={dashed ? 'arch-arrow arch-arrow--dashed' : 'arch-arrow'}>
            <path d={`M${x1} ${y1}L${x2} ${y2}`} />
            <path className="arch-head" d={head(x2, y2, x1, y1)} />
            {both ? <path className="arch-head" d={head(x1, y1, x2, y2)} /> : null}
        </g>
    );
}

const ENGINE = { x: 0, y: 156, w: WIDTH, h: 324 };
const CARD = { y: ENGINE.y + 118, w: 194, h: 190 };
const ROW3 = { y: 520, w: 190, h: 230 };

/** The drawing alone, for a page that sets it inside its own text. */
export function ArchitectureDrawing() {
    return (
        <svg
            className="arch"
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
            role="img"
            aria-labelledby="arch-title arch-desc"
        >
            <title id="arch-title">How Playdeck fits together</title>
            <desc id="arch-desc">
                You sign in to the app with your Concordium ID and wallet. The app talks to the persona engine, built on
                Pydantic AI, which holds sealed memory, the persona voice and the tools that reach your apps. The persona’s
                calls and answers pass through the gate, which checks every caller and anchors hash-chained receipts on
                Concordium every hour, to and from other agents over A2A v1.0, an ERC-8004 file and x402. The Phala vault sits
                under the engine; moving the memory key and app tokens into it is designed, not built.
            </desc>

            <Box
                x={0}
                y={0}
                w={300}
                h={116}
                Icon={UserRound}
                title="You"
                code="Concordium ID, wallet"
                lines={['Sign in, and approve', 'what commits you.']}
            />
            <Arrow x1={304} y1={58} x2={336} y2={58} />
            <Box x={340} y={0} w={300} h={116} Icon={AppWindow} title="The app" lines={['Chat, drafts to approve,', 'memory and receipts.']} />
            <Arrow x1={490} y1={120} x2={490} y2={ENGINE.y - 4} />

            <g className="arch-engine">
                <rect x={ENGINE.x} y={ENGINE.y} width={ENGINE.w} height={ENGINE.h} rx={20} />
                <Bot x={16} y={ENGINE.y + 15} width={18} height={18} strokeWidth={2.2} aria-hidden="true" className="arch-icon" />
                <text x={42} y={ENGINE.y + TITLE_Y} className="arch-title">
                    Persona engine
                </text>
                <text x={16} y={ENGINE.y + CODE_Y} className="arch-code">
                    {STACK.engine.code}
                </text>
                <text className="arch-text">
                    <tspan x={16} y={ENGINE.y + 78}>
                        Open source, typed, not tied to one model. Every step is
                    </tspan>
                    <tspan x={16} y={ENGINE.y + 98}>
                        traced, and personal data is stripped before a trace leaves.
                    </tspan>
                </text>
                <Pill x={WIDTH - 16 - pillWidth(STACK.engine.state)} y={ENGINE.y + 16} state={STACK.engine.state} />
            </g>

            <Box
                x={16}
                y={CARD.y}
                w={CARD.w}
                h={CARD.h}
                Icon={Brain}
                title="Sealed memory"
                code={STACK.memory.code}
                lines={['Each fact is sealed', 'with a key of yours.', 'Receipts carry only', 'its fingerprint.']}
                pills={[{ state: STACK.memory.state }]}
            />
            <Box
                x={223}
                y={CARD.y}
                w={CARD.w}
                h={CARD.h}
                Icon={PenLine}
                title="Persona voice"
                code={STACK.voice.code}
                lines={['Writes like you, from', 'your own messages.', 'Learns from every', 'edit you approve.']}
                pills={[{ state: STACK.voice.state }]}
            />
            <Box
                x={430}
                y={CARD.y}
                w={CARD.w}
                h={CARD.h}
                Icon={Plug}
                title="Connections"
                code="our own OAuth"
                lines={['Gmail, Calendar,', 'Notion, GitHub and', 'more, with only the', 'access you pick.']}
            />

            <Arrow x1={95} y1={ENGINE.y + ENGINE.h + 4} x2={95} y2={ROW3.y - 4} dashed />
            <Pill x={107} y={ENGINE.y + ENGINE.h + 9} state={STACK.vaultKeys.state} />
            <Arrow x1={320} y1={ENGINE.y + ENGINE.h + 4} x2={320} y2={ROW3.y - 4} />

            <Box
                x={0}
                y={ROW3.y}
                w={ROW3.w}
                h={ROW3.h}
                Icon={LockKeyhole}
                title="Phala vault"
                code="Intel TDX, attested"
                lines={['Keys are born inside', 'and stay there. App', 'tokens and the memory', 'key move in next.']}
                tone="vault"
                pills={[{ state: 'Built' }]}
            />
            <Box
                x={225}
                y={ROW3.y}
                w={ROW3.w}
                h={ROW3.h}
                Icon={ShieldCheck}
                title="The gate"
                lines={['Checks every caller.', 'Each decision is a', 'receipt, chained by', 'hash and anchored', 'hourly on Concordium.']}
                tone="ink"
                pills={[{ state: 'Live' }]}
            />
            <Arrow x1={419} y1={ROW3.y + 112} x2={446} y2={ROW3.y + 112} both />
            <Box
                x={450}
                y={ROW3.y}
                w={ROW3.w}
                h={ROW3.h}
                Icon={Network}
                title="Other agents"
                lines={['A2A v1.0, with a', 'signed Agent Card.', 'ERC-8004 file points', 'to your Concordium ID.', 'Paid over x402.']}
                pills={[
                    { label: 'A2A', state: STACK.a2a.state },
                    { label: 'ERC-8004', state: STACK.erc8004.state },
                ]}
            />

            <g className="arch-legend">
                <path className="arch-arrow--dashed" d={`M0 ${HEIGHT - 26}h28`} />
                <text x={38} y={HEIGHT - 21}>
                    A dashed line is designed, not built yet.
                </text>
            </g>
        </svg>
    );
}

const NOTES: Note[] = [
    {
        title: 'Open source inside',
        text: 'The engine is Pydantic AI and the memory is Mem0, both open source, so what decides and what remembers can be read by anyone.',
    },
    {
        title: 'Your key, but held by us for now',
        text: 'Each fact is sealed with a key derived for you alone, from a master key our server holds today. Until that key moves into the vault, this protects copies of the database, not against our server.',
    },
    {
        title: 'Open standards outside',
        sample: 'A2A v1.0, ERC-8004, x402',
        text: 'Other agents find, check and pay your persona with standards they already speak. Concordium supplies the verified human behind the card.',
    },
];

// The stack parts carry their own states, so two of them can land on the same word. Lines that share a state are
// joined, one line per state, most finished first.
function today(): { state: BuildState; text: string }[] {
    const lines: { state: BuildState; text: string }[] = [
        { state: 'Live', text: 'Wallet sign-in, the app on its public address, and the gate with its hourly anchor on Concordium testnet.' },
        { state: 'Built', text: 'The Phala vault: it has run sealed on Phala Cloud, and its hardware proof checked out.' },
        { state: STACK.memory.state, text: 'Sealed memory.' },
        { state: STACK.engine.state, text: 'The Pydantic AI engine.' },
        { state: STACK.voice.state, text: 'The persona voice.' },
        { state: STACK.a2a.state, text: 'A2A v1.0 with a signed Agent Card.' },
        { state: STACK.erc8004.state, text: 'The ERC-8004 registration file.' },
        { state: STACK.vaultKeys.state, text: 'App tokens and the memory key held inside the vault, drawn dashed.' },
    ];
    return STATES.map((state) => ({
        state,
        text: lines
            .filter((line) => line.state === state)
            .map((line) => line.text)
            .join(' '),
    })).filter((line) => line.text !== '');
}

/** The whole stack in one picture: who signs, what thinks and remembers, what checks callers, and what seals keys. */
export function Architecture() {
    return (
        <Diagram
            id="the-whole-stack"
            title={['The whole stack,', 'in one picture.']}
            lead="A verified human behind it, a sealed vault under it, payable over x402. You sign with your Concordium wallet, the persona thinks and remembers in its engine, the gate checks everyone who calls, and the Phala vault is where its keys will live."
            today={today()}
        >
            <div className="arch-frame">
                <ArchitectureDrawing />
            </div>
            <Notes items={NOTES} />
        </Diagram>
    );
}
