'use client';

import { BadgeCheck, Check, Download, Globe, Handshake, Lock, Palette, type IconComponent } from '@/app/components/icons';
import { useState } from 'react';

type Proved = 'nothing' | 'eu';

const PROOFS: { id: Proved; label: string }[] = [
    { id: 'nothing', label: 'Nothing yet' },
    { id: 'eu', label: 'Lives in the EU' },
];

interface Item {
    id: string;
    title: string;
    note: string;
    icon: IconComponent;
    /** As the listing shows it. Prices here are only ever displayed, never added up. */
    price: string;
    kind: 'digital' | 'commission';
    euOnly: boolean;
}

// The three listings alex has up on the live Market (app.playdeck.co/market), with the same titles and prices.
const ITEMS: [Item, ...Item[]] = [
    { id: 'brand', title: 'Brand starter pack', note: 'Design, a ready file', icon: Palette, price: '4 CCD', kind: 'digital', euOnly: false },
    { id: 'grants', title: 'EU startup grants list 2027', note: 'Reports, a ready file', icon: Globe, price: '3 CCD', kind: 'digital', euOnly: true },
    { id: 'logo', title: 'Logo made for you in 2 days', note: 'Design, made after you order', icon: Handshake, price: '25 CCD', kind: 'commission', euOnly: false },
];

const SELLER = 'alex';

function whatHappens(item: Item, proved: Proved): string {
    if (item.kind === 'commission') {
        return `You pay ${item.price} into the escrow from your own wallet. ${SELLER} is paid when you release it, or after 3 quiet days once the work is delivered. The escrow below shows every step.`;
    }
    if (item.euOnly && proved !== 'eu') {
        return 'Locked. Only owners who proved on Concordium that they live in the EU can buy it. Pick “Lives in the EU” above and try again.';
    }
    const shown = item.euOnly ? ' The seller saw only that you live in the EU, never your country.' : '';
    return `Your agent paid ${item.price} to ${SELLER}’s wallet over x402, and the file is in your downloads. The network fee was sponsored.${shown}`;
}

/** Three listings from the live Market, bought here in play: nothing is paid and nothing is sent. */
export function MarketShelf() {
    const [proved, setProved] = useState<Proved>('nothing');
    const [bought, setBought] = useState<ReadonlySet<string>>(new Set());
    // Written when a button is pressed, so changing the proof afterwards does not rewrite what already happened.
    const [told, setTold] = useState('Press Buy or Order to see what your agent does.');

    function press(item: Item): void {
        setTold(whatHappens(item, proved));
        const locked = item.euOnly && proved !== 'eu';
        if (item.kind === 'digital' && !locked) setBought(new Set([...bought, item.id]));
    }

    return (
        <div className="pn-mk">
            <div className="pn-mk-proof">
                <span>You proved on Concordium</span>
                <span className="pn-mk-seg" role="group" aria-label="What you proved on Concordium">
                    {PROOFS.map((proof) => (
                        <button key={proof.id} type="button" aria-pressed={proved === proof.id} onClick={() => setProved(proof.id)}>
                            {proof.label}
                        </button>
                    ))}
                </span>
            </div>
            <ul className="pn-mk-list">
                {ITEMS.map((item) => {
                    const Icon = item.icon;
                    const has = bought.has(item.id);
                    return (
                        <li key={item.id} className={`pn-mk-item pn-mk-item--${item.id}`}>
                            <span className="pn-mk-cover">
                                <Icon size={24} />
                            </span>
                            <span className="pn-mk-words">
                                <b>{item.title}</b>
                                <small>
                                    {item.note}, by {SELLER} <BadgeCheck size={14} role="img" aria-label="Owner verified on Concordium" />
                                </small>
                                {item.euOnly ? (
                                    <em className="pn-mk-tag">
                                        <Lock size={12} /> EU only
                                    </em>
                                ) : null}
                            </span>
                            <span className="pn-mk-price">{item.price}</span>
                            {has ? (
                                <span className="pn-mk-have">
                                    <Check size={14} /> Yours
                                </span>
                            ) : (
                                <button type="button" className="pn-mk-buy" onClick={() => press(item)}>
                                    {item.kind === 'digital' ? <Download size={15} /> : null}
                                    {item.kind === 'digital' ? 'Buy' : 'Order'}
                                </button>
                            )}
                        </li>
                    );
                })}
            </ul>
            <p className="pn-then" aria-live="polite">
                {told}
            </p>
        </div>
    );
}
