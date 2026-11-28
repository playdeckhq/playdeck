import { State } from '../State';

import { Arrow, Diagram, Node, Notes, type Note } from './parts';

// The checks in the order the gate runs them. The fifth has no verifier behind it yet.
const CHECKS: { text: string; inBuild?: true }[] = [
    { text: 'The signature is fresh and was made by the caller’s key.' },
    { text: 'The badge belongs to an Active agent in a trusted registry.' },
    { text: 'That agent’s bound key is the key that signed.' },
    { text: 'The key binding is still Active, with the same owner.' },
    { text: 'Owner facts, if you ask for them: 18 or older, lives in the EU, EU national.', inBuild: true },
    { text: 'Your own rules: a deny list, a limit per owner.' },
];

const NOTES: Note[] = [
    {
        title: 'Why a signature',
        text: 'A badge alone is a claim. The signature proves the caller holds the key right now.',
    },
    {
        title: 'A live lookup',
        text: 'The agent and its key binding are read from Concordium’s registries and cached for 60 seconds, which is also how long a revoke takes to bite.',
    },
    {
        title: 'A limit per human, not per key',
        text: 'Limits and deny lists are keyed by the owner’s account, not by the key. Making a thousand new keys does not help a spammer.',
    },
];

/** How a caller is checked before it reaches a persona, or any other endpoint behind the gate. */
export function Gate() {
    return (
        <Diagram
            id="the-gate"
            title={['How a caller is checked,', 'at the gate.']}
            lead="The gate is a few lines in front of an HTTP endpoint. It runs in front of every persona, and since 22 Nov in front of any address an owner names, at gate.playdeck.co."
            today={[
                { state: 'Live', text: 'Checks 1 to 4 and 6, the hash-chained log, and the anchor of that log on Concordium testnet, at a public address. The gate anchors when it starts and every hour while it is awake.' },
                { state: 'In build', text: 'Check 5, with Concordium’s Verify and Access: written and deployed. Step left: the first fact proved from a real owner’s wallet.' },
            ]}
        >
            <div className="dg-acts">
                <div className="dg-flow dg-flow--gate">
                    <Node title="An agent sends a request">
                        Signed by its own key, in the ERC-8128 format for Ethereum keys or with ed25519 for Solana keys, and
                        carrying its badge.
                    </Node>
                    <Arrow />
                    <div className="dg-node dg-node--ink dg-checks">
                        <b>The gate checks, in order</b>
                        <ol>
                            {CHECKS.map((check, index) => (
                                <li key={check.text}>
                                    <i aria-hidden="true">{index + 1}</i>
                                    <span>
                                        {check.text}
                                        {check.inBuild === true ? <State value="In build" /> : null}
                                    </span>
                                </li>
                            ))}
                        </ol>
                    </div>
                </div>

                <ul className="dg-branches dg-branches--two">
                    <li>
                        <Arrow to="down" label="all pass" />
                        <Node title="Your handler runs" tone="mint">
                            It is given the badge, the owner’s account and the chain the key lives on.
                        </Node>
                    </li>
                    <li>
                        <Arrow to="down" label="one fails" />
                        <Node title="401 or 403" tone="coral">
                            With the reason, and what a caller must bring to pass. 429 when an owner is over the limit, 503 when
                            the registry cannot be read.
                        </Node>
                    </li>
                </ul>

                <Arrow to="down" label="every decision" />

                <div className="dg-flow">
                    <Node title="Receipt">Each decision becomes one entry in a log, and each entry carries the hash of the one before.</Node>
                    <Arrow />
                    <Node title="Anchor" tone="sky">
                        The newest hash of the log goes on Concordium.
                    </Node>
                </div>
            </div>

            <Notes items={NOTES} />
        </Diagram>
    );
}
