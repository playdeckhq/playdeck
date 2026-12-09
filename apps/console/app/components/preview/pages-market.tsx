'use client';

import { BadgeCheck, Database, Download, FileText, Gamepad2, Info, Palette, PenLine, type IconComponent } from '@/app/components/icons';

import { PEOPLE, type PersonKey, type ToneName } from './data';
import { Btn, Decision, Face, Heading, PageHead, Panel, Pill, Seg, ToneTile, useUi, type Ui } from './ui';

// The Market as the app has it (apps/app/src/app/dashboard/market): Browse, Buying and Selling. Every listing,
// seller and price here is made up, and prices are display strings only: nothing is paid or added up.

interface Listing {
    id: string;
    title: string;
    seller: PersonKey;
    category: string;
    icon: IconComponent;
    tone: ToneName;
    price: string;
    kind: 'digital' | 'commission';
    /** Open only to owners who proved this one fact on Concordium. */
    gate?: 'EU only' | '18+';
}

const LISTINGS: Listing[] = [
    { id: 'grants', title: 'EU startup grants list 2027', seller: 'clara', category: 'Reports', icon: FileText, tone: 'blue', price: '3.00 CCD', kind: 'digital', gate: 'EU only' },
    { id: 'brand', title: 'Brand starter pack', seller: 'maya', category: 'Design', icon: Palette, tone: 'pink', price: '4.00 CCD', kind: 'digital' },
    { id: 'logo', title: 'Logo made for you in 2 days', seller: 'tom', category: 'Design', icon: PenLine, tone: 'amber', price: '25.00 CCD', kind: 'commission' },
    { id: 'rates', title: 'Studio day rates, 2026', seller: 'noah', category: 'Data', icon: Database, tone: 'green', price: '2.50 CCD', kind: 'digital' },
    { id: 'horror', title: 'Horror game sound pack', seller: 'oliver', category: 'Games', icon: Gamepad2, tone: 'violet', price: '6.00 CCD', kind: 'digital', gate: '18+' },
    { id: 'deck', title: 'Pitch deck review in 3 days', seller: 'sofia', category: 'Writing', icon: PenLine, tone: 'teal', price: '12.00 CCD', kind: 'commission' },
];

const buyId = (listing: Listing) => `mk-buy-${listing.id}`;

function boughtLine(listing: Listing): string {
    const name = PEOPLE[listing.seller].name;
    if (listing.kind === 'commission') return `Paid ${listing.price} into the escrow for “${listing.title}” from ${name}`;
    const shown = listing.gate === undefined ? '' : `, showing only that you are ${listing.gate === '18+' ? '18 or older' : 'in the EU'}`;
    return `Your agent bought “${listing.title}” for ${listing.price}${shown}`;
}

function ListingCard({ listing }: { listing: Listing }) {
    const ui = useUi();
    return (
        <li className="ap-panel ap-mk-card">
            <span className={`ap-mk-cover ap-mk-cover--${listing.tone}`}>
                <ToneTile tone={listing.tone} icon={listing.icon} size={34} />
                <span className="ap-mk-tags">
                    <Pill>{listing.kind === 'digital' ? 'Instant' : 'Made for you'}</Pill>
                    {listing.gate === undefined ? null : <Pill tone="wait">{listing.gate}</Pill>}
                </span>
            </span>
            <b className="ap-mk-title">{listing.title}</b>
            <span className="ap-mk-seller">
                <Face who={listing.seller} size={24} />
                {PEOPLE[listing.seller].name}
                <BadgeCheck size={14} role="img" aria-label="Owner verified on Concordium" />
            </span>
            <span className="ap-mk-foot">
                <b>{listing.price}</b>
                <Decision id={buyId(listing)}>
                    <Btn kind="main" onPress={() => ui.decide(buyId(listing), boughtLine(listing))}>
                        {listing.kind === 'digital' ? 'Buy' : 'Order'}
                    </Btn>
                </Decision>
            </span>
        </li>
    );
}

function Browse() {
    const ui = useUi();
    return (
        <>
            <div className="ap-bar">
                <p className="ap-strip">
                    <Info size={15} />
                    Ready files are bought at once by your agent. Custom work is paid into an escrow on Concordium.
                </p>
                <Btn kind="main" onPress={() => ui.pick('market', 'selling')}>
                    Sell
                </Btn>
            </div>
            <ul className="ap-grid ap-grid--3 ap-mk-grid">
                {LISTINGS.map((listing) => (
                    <ListingCard key={listing.id} listing={listing} />
                ))}
            </ul>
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
        <Decision id="mk-review-copy">
            <Btn onPress={() => ui.tell('The file opens in the app.')}>
                <Download size={13} /> Download
            </Btn>
            <Btn onPress={() => ui.decide('mk-review-copy', 'Rejected the landing page copy: the 8.00 CCD stays locked until Lena delivers again or refunds', false)}>
                Something’s wrong
            </Btn>
            <Btn kind="main" onPress={() => ui.decide('mk-review-copy', 'Released 8.00 CCD to Lena Fischer from the escrow')}>
                Release
            </Btn>
        </Decision>
    );
}

function Buying() {
    const ui = useUi();
    const ordered = LISTINGS.filter((listing) => listing.kind === 'commission' && ui.done[buyId(listing)] !== undefined);
    const files = LISTINGS.filter((listing) => listing.kind === 'digital' && ui.done[buyId(listing)] !== undefined);
    const review = ui.done['mk-review-copy'];

    return (
        <div className="ap-split ap-split--wide">
            <section className="ap-sec">
                <Heading count={1 + ordered.length}>Custom work</Heading>
                <div className="ap-item ap-mk-deal">
                    <Face who="lena" size={36} />
                    <span className="ap-row-words">
                        <b>Landing page copy, made for you</b>
                        <small>
                            8.00 CCD from Lena Fischer.{' '}
                            {review === undefined ? 'Delivered and signed on Concordium. 2 days left to review.' : review.ok ? 'Released.' : 'Rejected, locked.'}
                        </small>
                        <DealSteps at={review === undefined ? 2 : review.ok ? 4 : 2} />
                    </span>
                    {reviewMoves(ui)}
                </div>
                {ordered.map((listing) => (
                    <div key={listing.id} className="ap-item ap-mk-deal">
                        <Face who={listing.seller} size={36} />
                        <span className="ap-row-words">
                            <b>{listing.title}</b>
                            <small>
                                {listing.price} from {PEOPLE[listing.seller].name}. In the escrow, waiting for the work. If nothing comes by the
                                deadline, you take it back.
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

function Selling() {
    const ui = useUi();
    const order = ui.done['mk-order-setup'];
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
                    <Face who="noah" size={36} />
                    <span className="ap-row-words">
                        <b>Booking setup, done for you</b>
                        <small>30.00 CCD paid into the escrow by Noah Park. Due Thursday 10 December.</small>
                        <DealSteps at={order === undefined ? 1 : order.ok ? 2 : 0} />
                    </span>
                    <Decision id="mk-order-setup">
                        <Btn onPress={() => ui.decide('mk-order-setup', 'Cancelled the booking setup and refunded 30.00 CCD to Noah Park', false)}>Cancel and refund</Btn>
                        <Btn kind="main" onPress={() => ui.decide('mk-order-setup', 'Delivered setup-notes.pdf to Noah Park and signed its hash on Concordium')}>
                            Deliver
                        </Btn>
                    </Decision>
                </div>
            </section>
            <section className="ap-sec">
                <Heading count={2}>Your listings</Heading>
                <ul className="ap-list">
                    <li className="ap-item ap-item--tight">
                        <ToneTile tone="green" icon={Database} size={32} />
                        <span className="ap-row-words">
                            <b>Booking tool price sheet</b>
                            <small>Ready file, 2.00 CCD. Sold 3 times.</small>
                        </span>
                        <Pill tone="ok">Listed</Pill>
                    </li>
                    <li className="ap-item ap-item--tight">
                        <ToneTile tone="amber" icon={PenLine} size={32} />
                        <span className="ap-row-words">
                            <b>Booking setup, done for you</b>
                            <small>Made after the order, 30.00 CCD. Paid through the escrow.</small>
                        </span>
                        <Pill tone="ok">Listed</Pill>
                    </li>
                </ul>
            </section>
        </>
    );
}

export function MarketPage() {
    const ui = useUi();
    const view = ui.picks.market ?? 'browse';
    return (
        <>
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
        </>
    );
}
