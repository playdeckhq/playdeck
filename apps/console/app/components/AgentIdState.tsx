'use client';

import { useEffect, useState } from 'react';

import { AGENT_ID_LEDGER, LEDGER_CHAINS, addressOnExplorer, readLedger, shortAddress, type AgentIdLedger, type LedgerReading } from '@/lib/agent-id';

import { State } from './State';

/** Where the ledger stands today. With no ledger named it says so and asks the chain nothing. */
export function AgentIdState() {
    const ledger = AGENT_ID_LEDGER;
    if (ledger === undefined) {
        return (
            <ul className="legend">
                <li>
                    <State value="In build" />
                    The ledger is not deployed yet, on BNB Chain or on its test network. There is no address to show and
                    nothing to count.
                </li>
            </ul>
        );
    }
    return <Deployed ledger={ledger} />;
}

const NOT_READ: Record<Extract<LedgerReading, { read: false }>['why'], string> = {
    unreachable: 'The public endpoint did not answer, so the count could not be read. The explorer shows the ledger and every event of it.',
    'no-ledger': 'The endpoint found no contract at this address. Do not rely on it until the explorer shows one.',
};

function Deployed({ ledger }: { ledger: AgentIdLedger }) {
    const [reading, setReading] = useState<LedgerReading | null>(null);
    const chain = LEDGER_CHAINS[ledger.chainId];
    const onExplorer = addressOnExplorer(ledger.chainId, ledger.address);

    useEffect(() => {
        // The visitor's own browser asks the chain. A reading that arrives after the page moved on is dropped.
        let current = true;
        void readLedger(ledger).then((result) => {
            if (current) setReading(result);
        });
        return () => {
            current = false;
        };
    }, [ledger]);

    return (
        <>
            <dl className="strip">
                <div>
                    <dt>Ledger</dt>
                    <dd className="mono" title={ledger.address}>
                        {onExplorer === null ? shortAddress(ledger.address) : <a href={onExplorer}>{shortAddress(ledger.address)}</a>}
                    </dd>
                </div>
                <div>
                    <dt>Chain</dt>
                    <dd>{chain.name}</dd>
                </div>
                <div>
                    <dt>Owners with a key bound now</dt>
                    <dd aria-live="polite">{reading === null ? 'Reading the chain' : reading.read ? String(reading.owners) : 'Could not be read'}</dd>
                </div>
            </dl>
            <p className="fineprint">
                {reading === null
                    ? `Your browser is asking a public endpoint of ${chain.name}.`
                    : reading.read
                      ? 'Read in your browser from the ledger’s own counter, on a public endpoint. It counts addresses with at least one key bound; whether each still holds the credential is read by the gate on every request. '
                      : `${NOT_READ[reading.why]} `}
                {onExplorer === null ? null : <a href={onExplorer}>See the ledger on {chain.explorerName}</a>}
            </p>
            {reading?.read === true && !reading.credentialMatches ? (
                <p className="fineprint">
                    The contract at this address does not ask an owner to hold what this page names. Do not rely on it.
                </p>
            ) : null}
            {ledger.chainId === 97 ? (
                <p className="fineprint">
                    This is the test network. Agent ID does not exist there, so this ledger checks a stand-in, and every receipt says
                    so.
                </p>
            ) : null}
        </>
    );
}
