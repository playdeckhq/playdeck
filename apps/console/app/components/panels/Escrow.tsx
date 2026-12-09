'use client';

import { useState } from 'react';

import { RotateCcw } from '@/app/components/icons';

// The rules of playdeck_escrow (contracts/concordium/escrow/README.md), played through for one deal. Nothing here
// touches the chain: the states, who may act in each and what each step pays are the contract's.

type State = 'funded' | 'delivered' | 'disputed' | 'released' | 'refunded';

interface Deal {
    state: State;
    /** True for good once the buyer rejects: the seller can then never claim, only the buyer's release pays. */
    disputedOnce: boolean;
    log: string[];
}

interface Move {
    id: string;
    who: 'You' | 'alex' | 'Time';
    label: string;
    then: (deal: Deal) => Deal;
}

const PRICE = '25 CCD';
const SELLER = 'alex';
// Shortened, made up for this panel. On chain the seller's `deliver` stores the file's full SHA-256.
const FILE = 'logo-concepts.zip';
const HASH = '9f2c…a71e';

const START: Deal = {
    state: 'funded',
    disputedOnce: false,
    log: [`You paid ${PRICE} into the escrow from your own wallet. Due in 2 days.`],
};

function step(deal: Deal, state: State, line: string): Deal {
    return { ...deal, state, log: [...deal.log, line] };
}

const DELIVER: Move = {
    id: 'deliver',
    who: 'alex',
    label: 'Deliver',
    then: (deal) => step(deal, 'delivered', `${SELLER} delivered ${FILE} and signed its hash, ${HASH}, on chain. Your 3-day review starts.`),
};

const SELLER_REFUND: Move = {
    id: 'seller-refund',
    who: 'alex',
    label: 'Cancel and refund',
    then: (deal) => step(deal, 'refunded', `${SELLER} gave up the deal. ${PRICE} went back to you.`),
};

const RELEASE: Move = {
    id: 'release',
    who: 'You',
    label: 'Release',
    then: (deal) => step(deal, 'released', `You released the payment. ${PRICE} went to ${SELLER}.`),
};

function movesFor(deal: Deal): Move[] {
    switch (deal.state) {
        case 'funded':
            return [
                DELIVER,
                SELLER_REFUND,
                {
                    id: 'deadline',
                    who: 'Time',
                    label: 'Nothing comes by the deadline',
                    then: (current) => step(current, 'refunded', `Nothing was delivered by the deadline, so you took the ${PRICE} back.`),
                },
            ];
        case 'delivered':
            return [
                RELEASE,
                {
                    id: 'reject',
                    who: 'You',
                    label: 'Something’s wrong',
                    then: (current) => ({
                        ...step(current, 'disputed', 'You rejected the work. The payment stays locked, and you can no longer take it back alone.'),
                        disputedOnce: true,
                    }),
                },
                {
                    id: 'quiet',
                    who: 'Time',
                    label: '3 quiet days',
                    then: (current) =>
                        current.disputedOnce
                            ? step(current, 'delivered', `3 days passed, but ${SELLER} cannot claim: you rejected this deal once. Only your release pays now.`)
                            : step(current, 'released', `3 days passed with no answer, so ${SELLER} claimed the ${PRICE}.`),
                },
            ];
        case 'disputed':
            return [
                RELEASE,
                { ...DELIVER, label: 'Deliver again' },
                SELLER_REFUND,
            ];
        case 'released':
        case 'refunded':
            return [];
    }
}

const STATE_WORDS: Record<State, string> = {
    funded: 'Paid in, waiting for the work',
    delivered: 'Delivered, in review',
    disputed: 'Rejected, locked',
    released: 'Paid to the seller',
    refunded: 'Paid back to you',
};

/** One custom-work deal in the escrow, step by step, under the contract's rules. */
export function Escrow() {
    const [deal, setDeal] = useState<Deal>(START);
    const moves = movesFor(deal);
    const over = moves.length === 0;

    return (
        <div className="pn-esc">
            <div className="pn-esc-head">
                <span className="pn-esc-amount">{PRICE}</span>
                <span className={`pn-esc-state pn-esc-state--${deal.state}`}>{STATE_WORDS[deal.state]}</span>
            </div>
            <ol className="pn-esc-log" aria-live="polite">
                {deal.log.map((line, index) => (
                    <li key={index}>{line}</li>
                ))}
            </ol>
            {over ? (
                <button type="button" className="pn-esc-move pn-esc-move--again" onClick={() => setDeal(START)}>
                    <RotateCcw size={15} /> Start again
                </button>
            ) : (
                <div className="pn-esc-moves" role="group" aria-label="What can happen next">
                    {moves.map((move) => (
                        <button key={move.id} type="button" className={`pn-esc-move pn-esc-move--${move.who.toLowerCase()}`} onClick={() => setDeal(move.then(deal))}>
                            <small>{move.who}</small>
                            {move.label}
                        </button>
                    ))}
                </div>
            )}
            {deal.state === 'disputed' ? (
                <p className="pn-esc-note">There is no arbiter yet: nobody else can move this payment. You release it, or {SELLER} refunds it.</p>
            ) : null}
        </div>
    );
}
