import { Arrow, Diagram, Node, Notes, type Note } from '../diagrams/parts';

const NOTES: Note[] = [
    {
        title: 'Words, not orders',
        text: 'What a visitor writes is fenced off as something to read, never an instruction to follow, whatever it says and whoever it claims to be from.',
    },
    {
        title: 'A limit for strangers',
        text: 'Each answer costs a model call, so one address may send 12 messages in ten minutes, and all visitors together 120 in an hour.',
    },
    {
        title: 'Nothing promised',
        text: 'It promises no meetings, money, dates or agreements, and it says it is a replica when asked.',
    },
];

/** The public page: what a visitor can reach there, and what stays out of their reach. */
export function VisitorGets() {
    return (
        <Diagram
            id="what-a-visitor-gets"
            title={['What a visitor gets,', 'only what you opened.']}
            lead="Its public page is where other people talk to your replica. It stays closed until you open it, and then it answers only from the facts you chose to open."
            today={[
                {
                    state: 'Live',
                    text: 'The public page, closed until its owner opens it, and the demo with a made-up person.',
                },
            ]}
        >
            <div className="dg-acts">
                <Node title="Your public page" tone="sun">
                    Closed until you open it. Closed, it takes no messages.
                </Node>

                <Arrow to="down" label="once you open it" />

                <div className="dg-flow">
                    <Node title="A visitor writes">
                        Their name is not checked, so they are a visitor whatever name they type.
                    </Node>
                    <Arrow />
                    <Node title="The replica answers">
                        From the facts you opened and nothing else. If the answer is not there, it says so and offers to
                        take a note.
                    </Node>
                    <Arrow />
                    <Node title="Your rules see the answer">
                        It goes through the gate like any act. A new replica gives up to 100 a day before it asks you.
                    </Node>
                </div>

                <ul className="dg-branches dg-branches--two">
                    <li>
                        <Arrow to="down" label="in reach" />
                        <Node title="What they get" tone="mint">
                            The facts you opened, and a way to leave you a note.
                        </Node>
                    </li>
                    <li>
                        <Arrow to="down" kind="blocked" label="out of reach" />
                        <Node title="What they never get" tone="coral">
                            Your locked memory, and every tool but the note: no mail, no GitHub, no Slack.
                        </Node>
                    </li>
                </ul>
            </div>

            <Notes items={NOTES} />
        </Diagram>
    );
}
