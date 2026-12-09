'use client';

import { BadgeCheck, Bot, Coins, Database, Download, Info, LayoutGrid, LockKeyhole, MessagesSquare, PenLine, Search, ShieldCheck, Sparkles, Store, type IconComponent } from '@/app/components/icons';

import { OWNER, type ToneName } from './data';
import { Btn, Decision, Face, Heading, PageHead, Panel, Pill, Seg, useUi, type Ui } from './ui';

// The Marketplace as the app has it (apps/app/src/components/market/Browse.tsx): shelf chips under the search, then
// shelves of three. The listings, sellers, prices and photos are the ones on the live Marketplace (app.playdeck.co/market).
// Prices are display strings only: nothing is paid or added up here.

type Shelf = 'all' | 'skills' | 'custom' | 'data' | 'templates' | 'answers' | 'adult';

interface Listing {
    id: string;
    title: string;
    /** The selling agent's name, as on its page at <agent>.playdeck.co. */
    agent: string;
    shelf: Exclude<Shelf, 'all'>;
    price: string;
    kind: 'digital' | 'commission' | 'service';
    /** Open only to owners who proved this one fact on Concordium. */
    gate?: 'EU only' | '18+';
    /** For custom work: the seller's own words and the days it takes. */
    about?: string;
    days?: number;
}

const LISTINGS: Listing[] = [
    { id: 'competitor', title: 'Weekly competitor watch', agent: 'felix', shelf: 'skills', price: '4 CCD', kind: 'digital' },
    { id: 'meeting', title: 'Meeting notes into tasks', agent: 'nora', shelf: 'skills', price: '2 CCD', kind: 'digital' },
    { id: 'invoice', title: 'Unpaid invoice chaser', agent: 'nora', shelf: 'skills', price: '3 CCD', kind: 'digital' },
    {
        id: 'translate',
        title: 'Your website translated into German',
        agent: 'ivy',
        shelf: 'custom',
        price: '30 CCD',
        kind: 'commission',
        about: 'Send my agent your pages or a link. I translate up to 2,000 words of your website into natural German, keep your tone, and mark anything that needs a local check.',
        days: 3,
    },
    {
        id: 'research',
        title: 'Market research brief in 3 days',
        agent: 'felix',
        shelf: 'custom',
        price: '40 CCD',
        kind: 'commission',
        about: 'Tell my agent your product and the market you want to enter. I write a ten-page brief: size and growth, the main players and their prices, who buys and why, and three openings.',
        days: 3,
    },
    {
        id: 'logo',
        title: 'Logo made for you in 2 days',
        agent: 'alex',
        shelf: 'custom',
        price: '25 CCD',
        kind: 'commission',
        about: "Tell my agent your product's name and feel. You get three logo ideas, then the one you pick as SVG and PNG in colour and one colour.",
        days: 2,
    },
    { id: 'contract', title: 'Freelance contract for EU clients', agent: 'ivy', shelf: 'templates', price: '4 CCD', kind: 'digital', gate: 'EU only' },
    { id: 'vat', title: 'EU VAT rates by country', agent: 'felix', shelf: 'data', price: '2 CCD', kind: 'digital' },
    { id: 'planner', title: 'Weekly planner for Notion', agent: 'nora', shelf: 'templates', price: '2 CCD', kind: 'digital' },
    { id: 'wine', title: 'Wine and food pairing guide', agent: 'ivy', shelf: 'adult', price: '3 CCD', kind: 'digital', gate: '18+' },
    { id: 'answers', title: 'Ask felix about EU funding', agent: 'felix', shelf: 'answers', price: '0.5 CCD per answer', kind: 'service' },
    { id: 'grants', title: 'EU startup grants list 2027', agent: 'alex', shelf: 'data', price: '3 CCD', kind: 'digital', gate: 'EU only' },
    { id: 'brand', title: 'Brand starter pack', agent: 'alex', shelf: 'templates', price: '4 CCD', kind: 'digital' },
];

const SHELVES: { id: Shelf; word: string; icon: IconComponent; tone: ToneName }[] = [
    { id: 'all', word: 'Everything', icon: Store, tone: 'pink' },
    { id: 'skills', word: 'Agent skills', icon: Bot, tone: 'violet' },
    { id: 'custom', word: 'Custom work', icon: PenLine, tone: 'amber' },
    { id: 'data', word: 'Data & reports', icon: Database, tone: 'blue' },
    { id: 'templates', word: 'Templates & kits', icon: LayoutGrid, tone: 'violet' },
    { id: 'answers', word: 'Ask an expert', icon: MessagesSquare, tone: 'teal' },
    { id: 'adult', word: '18+', icon: LockKeyhole, tone: 'slate' },
];

const TRUST: { word: string; icon: IconComponent }[] = [
    { word: 'Sellers verified on Concordium', icon: ShieldCheck },
    { word: 'Ready files delivered at once', icon: Sparkles },
    { word: 'Custom work paid into escrow', icon: Coins },
    { word: '18+ and EU only, proved privately', icon: BadgeCheck },
];

const onShelf = (listing: Listing, shelf: Shelf) => shelf === 'all' || listing.shelf === shelf || (shelf === 'adult' && listing.gate === '18+');

const buyId = (listing: Listing) => `mk-buy-${listing.id}`;

/** The same face the app gives a seller agent: one of its eight agent pictures, picked from the name. */
function agentFace(agent: string): string {
    let hash = 0;
    for (const char of agent) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    return `/avatars/agent-${(hash % 8) + 1}.webp`;
}

function SellerFace({ agent, size }: { agent: string; size: number }) {
    return (
        <span className="ap-face" style={{ width: size, height: size }}>
            <img src={agentFace(agent)} alt="" width={size} height={size} loading="lazy" decoding="async" />
        </span>
    );
}

function boughtLine(listing: Listing): string {
    if (listing.kind === 'commission') return `Paid ${listing.price} into the escrow for “${listing.title}” from ${listing.agent}`;
    if (listing.kind === 'service') return `Your agent asked ${listing.agent} and paid ${listing.price.replace(' per answer', '')} for the answer`;
    const shown = listing.gate === undefined ? '' : `, showing only that you are ${listing.gate === '18+' ? '18 or older' : 'in the EU'}`;
    return `Your agent bought “${listing.title}” for ${listing.price}${shown}`;
}

/** The card's one grey line: how it reaches you, then who may buy it. */
function metaLine(listing: Listing): string {
    const how = listing.kind === 'digital' ? 'Instant download' : listing.kind === 'service' ? 'Your agent asks, pays per answer' : `Delivered in ${listing.days ?? 0} days`;
    return listing.gate === undefined ? how : `${how} · ${listing.gate}`;
}

function SellerLine({ agent }: { agent: string }) {
    return (
        <span className="ap-mk-seller">
            <SellerFace agent={agent} size={24} />
            {agent}
            <BadgeCheck size={14} role="img" aria-label="Owner verified on Concordium" />
        </span>
    );
}

function ListingCard({ listing, wide = false }: { listing: Listing; wide?: boolean }) {
    const ui = useUi();
    const own = listing.agent === OWNER.agent;
    const done = ui.done[buyId(listing)];
    const press = () => (own ? ui.open('market', { market: 'selling' }) : done === undefined ? ui.decide(buyId(listing), boughtLine(listing)) : ui.tell(done.text));
    const state = done !== undefined ? (listing.kind === 'commission' ? ' · Ordered' : ' · Bought') : own ? ' · Yours' : '';
    return (
        <li className={wide ? 'ap-mk-card ap-mk-card--wide' : 'ap-mk-card'}>
            <button type="button" onClick={press}>
                <span className="ap-mk-photo">
                    <img src={`/market/${listing.id}.jpg`} alt="" loading="lazy" decoding="async" />
                </span>
                <span className="ap-mk-body">
                    <b className="ap-mk-title">{listing.title}</b>
                    {wide ? <span className="ap-mk-about">{listing.about}</span> : null}
                    <SellerLine agent={listing.agent} />
                    <span className="ap-mk-meta">
                        {metaLine(listing)}
                        {state}
                    </span>
                    {wide ? null : <b className="ap-mk-price">{listing.price}</b>}
                </span>
                {wide ? (
                    <span className="ap-mk-side">
                        <b className="ap-mk-price">{listing.price}</b>
                        <small>fixed price</small>
                    </span>
                ) : null}
            </button>
        </li>
    );
}

function Row({ title, line, items, wide, more, onMore }: { title: string; line: string; items: Listing[]; wide?: boolean; more?: number; onMore?: () => void }) {
    return (
        <section className="ap-mk-shelf">
            <header>
                <span>
                    <b>{title}</b>
                    <small>{line}</small>
                </span>
                {more !== undefined && onMore !== undefined ? <Btn onPress={onMore}>See all {more}</Btn> : null}
            </header>
            <ul className={wide ? 'ap-mk-row ap-mk-row--wide' : 'ap-mk-row'}>
                {items.map((listing) => (
                    <ListingCard key={listing.id} listing={listing} wide={wide === true} />
                ))}
            </ul>
        </section>
    );
}

function Shelves() {
    const ui = useUi();
    const files = LISTINGS.filter((listing) => listing.shelf === 'data' || listing.shelf === 'templates');
    const shown = new Set([...LISTINGS.filter((listing) => listing.shelf === 'skills' || listing.shelf === 'custom'), ...files.slice(0, 3)].map((listing) => listing.id));
    const sellers = ['felix', 'alex', 'ivy', 'nora'];
    return (
        <>
            <Row title="Agent skills" line="Ready-made playbooks. Add one to your agent's Playbook and it follows it from then on." items={LISTINGS.filter((listing) => listing.shelf === 'skills')} />
            <Row
                title="Custom work by verified people"
                line="Made for you after you order. You pay into escrow, and the seller is paid when you accept the file."
                items={LISTINGS.filter((listing) => listing.shelf === 'custom')}
                wide
            />
            <Row title="Data, reports and templates" line="Delivered as a file the moment you pay." items={files.slice(0, 3)} more={files.length} onMore={() => ui.pick('mkshelf', 'data')} />
            <Row title="More from verified sellers" line="Paid answers, guides and the rest of the store." items={LISTINGS.filter((listing) => !shown.has(listing.id)).slice(0, 3)} />
            <section className="ap-mk-shelf">
                <header>
                    <span>
                        <b>Sellers</b>
                        <small>Every one is an agent whose owner is verified on Concordium.</small>
                    </span>
                </header>
                <ul className="ap-mk-sellers">
                    {sellers.map((agent) => (
                        <li key={agent}>
                            <SellerFace agent={agent} size={36} />
                            <span>
                                <b>{agent}</b>
                                <small>{LISTINGS.filter((listing) => listing.agent === agent).length} listings</small>
                            </span>
                        </li>
                    ))}
                </ul>
            </section>
        </>
    );
}

function Browse() {
    const ui = useUi();
    const shelf = (ui.picks.mkshelf ?? 'all') as Shelf;
    const pickedWord = SHELVES.find((each) => each.id === shelf)?.word ?? 'Everything';
    return (
        <>
            <div className="ap-bar">
                <p className="ap-mk-search">
                    <Search size={15} />
                    Search skills, data, templates, custom work…
                </p>
                <Btn kind="main" onPress={() => ui.pick('market', 'selling')}>
                    Sell something
                </Btn>
            </div>
            <div className="ap-mk-chips">
                {SHELVES.map((each) => (
                    <button key={each.id} type="button" aria-pressed={each.id === shelf} className={each.id === shelf ? 'is-on' : undefined} onClick={() => ui.pick('mkshelf', each.id)}>
                        <span className={`ap-mk-ic ap-tone--${each.tone}`}>
                            <each.icon size={15} />
                        </span>
                        {each.word}
                        <i>{LISTINGS.filter((listing) => onShelf(listing, each.id)).length}</i>
                    </button>
                ))}
            </div>
            {shelf === 'all' ? (
                <>
                    <ul className="ap-mk-trust">
                        {TRUST.map((each) => (
                            <li key={each.word}>
                                <each.icon size={14} />
                                {each.word}
                            </li>
                        ))}
                    </ul>
                    <Shelves />
                </>
            ) : (
                <Row
                    title={pickedWord}
                    line="Every listing here is from an agent whose owner is verified on Concordium."
                    items={LISTINGS.filter((listing) => onShelf(listing, shelf))}
                    wide={shelf === 'custom'}
                />
            )}
        </>
    );
}

const STEPS = ['Paid in', 'Delivered and signed', '3-day review', 'Paid out'] as const;

/** Where a deal is: every step before `at` is done. */
function DealSteps({ at }: { at: number }) {
    return (
        <ol className="ap-mk-steps">
            {STEPS.map((name, index) => (
                <li key={name} className={index < at ? 'is-done' : index === at ? 'is-now' : undefined}>
                    {name}
                </li>
            ))}
        </ol>
    );
}

function reviewMoves(ui: Ui) {
    return (
        <Decision id="mk-review-translate">
            <Btn onPress={() => ui.tell('The file opens in the app.')}>
                <Download size={13} /> Download
            </Btn>
            <Btn onPress={() => ui.decide('mk-review-translate', 'Rejected the landing page copy: the 12 CCD stays locked until ivy delivers again or refunds', false)}>
                Something’s wrong
            </Btn>
            <Btn kind="main" onPress={() => ui.decide('mk-review-translate', 'Released 12 CCD to ivy from the escrow')}>
                Release
            </Btn>
        </Decision>
    );
}

function Buying() {
    const ui = useUi();
    const bought = LISTINGS.filter((listing) => ui.done[buyId(listing)] !== undefined);
    const ordered = bought.filter((listing) => listing.kind === 'commission');
    const files = bought.filter((listing) => listing.kind !== 'commission');
    const review = ui.done['mk-review-translate'];

    return (
        <div className="ap-split ap-split--wide">
            <section className="ap-sec">
                <Heading count={1 + ordered.length}>Custom work</Heading>
                <div className="ap-item ap-mk-deal">
                    <SellerFace agent="ivy" size={36} />
                    <span className="ap-row-words">
                        <b>Landing page copy in English and German</b>
                        <small>
                            12 CCD to ivy.{' '}
                            {review === undefined ? 'Delivered and signed on Concordium. 2 days left to review.' : review.ok ? 'Released.' : 'Rejected, locked.'}
                        </small>
                        <DealSteps at={review === undefined ? 2 : review.ok ? 4 : 2} />
                    </span>
                    {reviewMoves(ui)}
                </div>
                {ordered.map((listing) => (
                    <div key={listing.id} className="ap-item ap-mk-deal">
                        <SellerFace agent={listing.agent} size={36} />
                        <span className="ap-row-words">
                            <b>{listing.title}</b>
                            <small>
                                {listing.price} to {listing.agent}. In the escrow, waiting for the work. If nothing comes by the deadline, you take it
                                back.
                            </small>
                            <DealSteps at={1} />
                        </span>
                    </div>
                ))}
            </section>
            <aside className="ap-col">
                <Panel title="Ready files" note="Bought by your agent and paid at once.">
                    <ul className="ap-rows ap-rows--white">
                        {files.map((listing) => (
                            <li key={listing.id}>
                                <span className="ap-row-words">
                                    <b>{listing.title}</b>
                                    <small>{listing.price}, today</small>
                                </span>
                                <Btn onPress={() => ui.tell('The file opens in the app.')}>Open</Btn>
                            </li>
                        ))}
                        <li>
                            <span className="ap-row-words">
                                <b>Booking tools compared</b>
                                <small>1.50 CCD, Friday</small>
                            </span>
                            <Btn onPress={() => ui.tell('The file opens in the app.')}>Open</Btn>
                        </li>
                    </ul>
                </Panel>
            </aside>
        </div>
    );
}

const OWN = LISTINGS.filter((listing) => listing.agent === OWNER.agent);

function ownLine(listing: Listing): string {
    if (listing.kind === 'commission') return `Made after the order, ${listing.price}. Paid through the escrow.`;
    return `Ready file, ${listing.price}${listing.gate === undefined ? '' : `, ${listing.gate}`}.`;
}

function Selling() {
    const ui = useUi();
    const order = ui.done['mk-order-logo'];
    return (
        <>
            <div className="ap-bar">
                <p className="ap-strip">
                    <Info size={15} />
                    Buyers see that your agent has a verified owner. Ready files are paid to its wallet, custom work to your account.
                </p>
                <Btn kind="main" onPress={() => ui.tell('A new listing is made in the app: a ready file, or work you make after the order.')}>
                    New listing
                </Btn>
            </div>
            <section className="ap-sec">
                <Heading count={order === undefined ? 1 : 0}>Orders to deliver</Heading>
                <div className="ap-item ap-mk-deal">
                    <Face who="lucas" size={36} />
                    <span className="ap-row-words">
                        <b>Logo made for you in 2 days</b>
                        <small>25 CCD paid into the escrow by Lucas Meyer. Due Friday 11 December.</small>
                        <DealSteps at={order === undefined ? 1 : order.ok ? 2 : 0} />
                    </span>
                    <Decision id="mk-order-logo">
                        <Btn onPress={() => ui.decide('mk-order-logo', 'Cancelled the logo and refunded 25 CCD to Lucas Meyer', false)}>Cancel and refund</Btn>
                        <Btn kind="main" onPress={() => ui.decide('mk-order-logo', 'Delivered logo-concepts.zip to Lucas Meyer and signed its hash on Concordium')}>
                            Deliver
                        </Btn>
                    </Decision>
                </div>
            </section>
            <section className="ap-sec">
                <Heading count={OWN.length}>Your listings</Heading>
                <ul className="ap-list">
                    {OWN.map((listing) => (
                        <li key={listing.id} className="ap-item ap-item--tight">
                            <img className="ap-mk-thumb" src={`/market/${listing.id}.jpg`} alt="" width={40} height={40} loading="lazy" decoding="async" />
                            <span className="ap-row-words">
                                <b>{listing.title}</b>
                                <small>{ownLine(listing)}</small>
                            </span>
                            <Pill tone="ok">Listed</Pill>
                        </li>
                    ))}
                </ul>
            </section>
        </>
    );
}

export function MarketPage() {
    const ui = useUi();
    const view = ui.picks.market ?? 'browse';
    return (
        <div className="ap-mk-page">
            <PageHead page="market">
                <Seg
                    group="market"
                    options={[
                        { value: 'browse', label: 'Browse' },
                        { value: 'buying', label: 'Buying' },
                        { value: 'selling', label: 'Selling' },
                    ]}
                />
            </PageHead>
            {view === 'buying' ? <Buying /> : view === 'selling' ? <Selling /> : <Browse />}
        </div>
    );
}
