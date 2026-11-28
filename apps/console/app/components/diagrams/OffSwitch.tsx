import { Arrow, Diagram, Node } from './parts';

interface Way {
    where: string;
    youDo: string;
    then: string;
    /** What the way still works without. */
    holds?: string;
}

const WAYS: Way[] = [
    {
        where: 'In the app',
        youDo: 'Press Stop persona, or Disconnect on one app.',
        then: 'The vault deletes the tokens and asks Google to cancel them.',
    },
    {
        where: 'In your wallet',
        youDo: 'Revoke the persona on Concordium.',
        then: 'The vault sees the revoke on chain, wipes the tokens and stops.',
        holds: 'Works even if our website is down.',
    },
    {
        where: 'At Google',
        youDo: 'In your Google Account, remove the persona from the apps that have access.',
        then: 'Google cancels the token at the source.',
        holds: 'Works even if we disappear.',
    },
];

/** The three ways to take a persona's access away. */
export function OffSwitch() {
    return (
        <Diagram
            id="the-off-switch"
            title={['The off switch,', 'three ways out.']}
            lead="You are never locked in. Two of the three ways do not depend on us at all."
            today={[
                { state: 'Live', text: 'Revoking the persona from the owner’s own account: every gate turns it away and it takes no calls. Agent 1277 was switched off this way on testnet by its owner’s test account (index 19553). Not run yet: a revoke from a real owner’s wallet.' },
                { state: 'In build', text: 'The vault wiping what it holds, your memory key and the persona’s own account included, when the server sees the revoke. Deployed; it has not run on the hosted stack yet.' },
                { state: 'Designed', text: 'The Stop button in the app that wipes the tokens. The third way is Google’s own control and needs nothing from us.' },
            ]}
        >
            <div className="dg-acts">
                <ul className="dg-branches">
                    {WAYS.map((way) => (
                        <li key={way.where}>
                            <Node title={way.where} tone="sun">
                                {way.youDo}
                            </Node>
                            <Arrow to="down" />
                            <Node title={way.then}>{way.holds}</Node>
                        </li>
                    ))}
                </ul>

                <Arrow to="down" />

                <Node title="Access is gone" tone="ink">
                    The tokens are wiped or cancelled and the persona stops. The first two ways also leave a revoke receipt on
                    Concordium. You can start again at any time.
                </Node>
            </div>
        </Diagram>
    );
}
