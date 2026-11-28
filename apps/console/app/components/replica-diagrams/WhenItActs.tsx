import { Arrow, Diagram, Node, Notes, type Note } from '../diagrams/parts';

// The rules a new replica starts with, before its owner has set any: answers and notes are allowed up to a limit a
// day, and anything without a rule waits for the owner.
const EXAMPLE: { does: string; rule: 'alone' | 'asks you' }[] = [
    { does: 'Answer a visitor from facts you opened', rule: 'alone' },
    { does: 'Take a note for you', rule: 'alone' },
    { does: 'Give visitors a 101st answer in a day', rule: 'asks you' },
    { does: 'Anything else', rule: 'asks you' },
];

const NOTES: Note[] = [
    {
        title: 'Why the rules sit outside the model',
        text: 'A message can hide instructions for the model, and the model can be fooled by them. The rules are plain code, so nothing the model reads can widen them.',
    },
];

/** What happens between something arriving and the replica acting on it. */
export function WhenItActs() {
    return (
        <Diagram
            id="when-it-acts"
            title={['When the replica wants to act,', 'your rules decide.']}
            lead="The model only drafts and proposes. Plain code holds every act to your rules, and every outcome leaves a receipt, a refusal included."
            today={[
                {
                    state: 'Live',
                    text: 'Your rules with daily limits, Needs you, suggested rules after three same choices, and the receipts.',
                },
                {
                    state: 'In build',
                    text: 'Answering on Telegram: connecting the bot. Gmail: connecting the mailbox. Looking after issues in your repositories: your first repository is still to be listed.',
                },
            ]}
        >
            <div className="dg-acts">
                <div className="dg-flow">
                    <Node title="Something arrives">
                        A visitor’s message, a new issue in a repository you listed, a mail, or a word from you.
                    </Node>
                    <Arrow />
                    <Node title="The model drafts">It proposes a reply or an act. It cannot do anything by itself.</Node>
                </div>

                <Arrow to="down" />

                <Node title="Your rules: is it allowed?" tone="ink">
                    A rule for the one asking beats a general one. With no rule at all, it asks you.
                </Node>

                <ul className="dg-branches">
                    <li>
                        <Arrow to="down" />
                        <Node title="Alone" tone="mint">
                            Allowed, up to its limit a day.
                        </Node>
                        <Arrow to="down" />
                        <Node title="It acts">Through the gateway. Past the limit, it asks you instead.</Node>
                    </li>
                    <li>
                        <Arrow to="down" />
                        <Node title="Ask first" tone="sun">
                            A reply to a mail always is. Once it has read your mail, so is every act that follows.
                        </Node>
                        <Arrow to="down" />
                        <Node title="It waits in Needs you">
                            Approve it, change the words or decline, on your page or on Telegram. Unanswered, it lapses
                            after 48 hours.
                        </Node>
                    </li>
                    <li>
                        <Arrow to="down" />
                        <Node title="Never" tone="coral">
                            Refused at once.
                        </Node>
                        <Arrow to="down" />
                        <Node title="Nothing is done">The refusal is written down like any act.</Node>
                    </li>
                </ul>

                <Arrow to="down" label="every outcome" />

                <div className="dg-flow">
                    <Node title="A receipt">
                        What happened and why, with a hash of the words, not the words. Each carries the hash of the one
                        before.
                    </Node>
                    <Arrow />
                    <Node title="The same choice three times">
                        You approve or decline the same act for the same person three times running.
                    </Node>
                    <Arrow />
                    <Node title="A suggested rule" tone="sky">
                        It counts only once you accept it.
                    </Node>
                </div>
            </div>

            <div className="dg-aside">
                <div className="dg-example">
                    <b>A new replica, before you set any rule</b>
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
