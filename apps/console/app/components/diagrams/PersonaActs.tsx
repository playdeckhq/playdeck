import { Arrow, Diagram, Node, Notes, type Note } from './parts';

// One request, step by step, with the rule that decides each step.
const EXAMPLE: { does: string; rule: 'alone' | 'asks you' }[] = [
    { does: 'Read your calendar', rule: 'alone' },
    { does: 'Draft a reply', rule: 'alone' },
    { does: 'Send the reply', rule: 'asks you' },
    { does: 'Create the event', rule: 'alone' },
];

const NOTES: Note[] = [
    {
        title: 'Why the rules sit outside the AI',
        text: 'An email can hide instructions for the AI. This is called prompt injection, and the AI can be fooled by it. The rule engine is plain code, so text inside an email can never change your rules.',
    },
];

/** What happens between something arriving and the persona acting on it. */
export function PersonaActs() {
    return (
        <Diagram
            id="when-the-persona-acts"
            title={['When the persona wants to act,', 'your rules decide.']}
            lead="The AI only proposes. Rules written in plain code decide, and every outcome leaves a receipt, a blocked attempt included."
            today={[
                { state: 'Built', text: 'Asking you before something that commits you, and a receipt for each answer you give, anchored on Concordium testnet. What the persona does alone leaves no receipt yet.' },
                { state: 'Designed', text: 'The rest of this flow.' },
            ]}
        >
            <div className="dg-acts">
                <div className="dg-flow">
                    <Node title="Something happens">A new email, your chat message, a schedule or another agent.</Node>
                    <Arrow />
                    <Node title="The persona reads what it needs">With your sealed token, inside the vault.</Node>
                    <Arrow />
                    <Node title="The private AI proposes a plan">The model runs in its own sealed machine.</Node>
                </div>

                <Arrow to="down" />

                <Node title="Your rules: is it allowed?" tone="ink">
                    Each step of the plan is checked on its own.
                </Node>

                <ul className="dg-branches">
                    <li>
                        <Arrow to="down" />
                        <Node title="Do alone" tone="mint">
                            Low risk: read, draft.
                        </Node>
                        <Arrow to="down" />
                        <Node title="The persona does it">Through the app’s own API, with your sealed token.</Node>
                    </li>
                    <li>
                        <Arrow to="down" />
                        <Node title="Ask me first" tone="sun">
                            Sensitive: send, pay.
                        </Node>
                        <Arrow to="down" />
                        <Node title="You approve or decline">In the app. Approve, and the persona does it. Decline, and nothing is sent.</Node>
                    </li>
                    <li>
                        <Arrow to="down" />
                        <Node title="Never" tone="coral">
                            Forbidden: delete, forward everything.
                        </Node>
                        <Arrow to="down" />
                        <Node title="Nothing is sent">You get an alert. Blocked attempts are logged too.</Node>
                    </li>
                </ul>

                <Arrow to="down" label="every outcome" />

                <div className="dg-flow">
                    <Node title="A receipt is written">What, when, which rule. Signed inside the vault and chained to the one before.</Node>
                    <Arrow />
                    <Node title="Proof goes on Concordium" tone="sky">
                        A hash of the latest receipts.
                    </Node>
                    <Arrow />
                    <Node title="You see it in your feed">Every entry has a link to verify it.</Node>
                </div>
            </div>

            <div className="dg-aside">
                <div className="dg-example">
                    <b>An example: “Can we meet on Tuesday?”</b>
                    <ol>
                        {EXAMPLE.map((step) => (
                            <li key={step.does}>
                                <span>{step.does}</span>
                                <em className={step.rule === 'alone' ? 'dg-rule dg-rule--alone' : 'dg-rule dg-rule--ask'}>{step.rule}</em>
                            </li>
                        ))}
                    </ol>
                </div>
                <Notes items={NOTES} />
            </div>
        </Diagram>
    );
}
