import { Arrow, Diagram, Node } from '../diagrams/parts';

interface Way {
    title: string;
    youDo: string;
    then: string;
    after: string;
}

const WAYS: Way[] = [
    {
        title: 'Lock the memory',
        youDo: 'Press Lock now, or let the hours you chose run out.',
        then: 'The key is wiped from the machine',
        after: 'What it knows of you and its mail drafts cannot be read until you open them again.',
    },
    {
        title: 'Make a new key',
        youDo: 'When your recovery key may have been seen.',
        then: 'The old key opens nothing',
        after: 'Everything is encrypted again under the new key, and your other passkeys lose their copy.',
    },
    {
        title: 'Forget a fact',
        youDo: 'On the Memory page, one fact at a time.',
        then: 'It is gone from the memory',
        after: 'The memory is written again without it, and a receipt notes that a fact was forgotten.',
    },
    {
        title: 'Close the public page',
        youDo: 'Or make a fact you opened private again.',
        then: 'It takes no messages',
        after: 'Until you open it again. A fact you close is heard only by you.',
    },
];

/** The four ways to take back what the replica holds or shows. */
export function TakingItBack() {
    return (
        <Diagram
            id="taking-it-back"
            title={['Taking it back,', 'four ways.']}
            lead="Four controls on your own page take back what the replica holds or shows."
            today={[
                { state: 'Live', text: 'Locking the memory, forgetting a fact and closing the public page.' },
                { state: 'In build', text: 'A new recovery key: tested on a laptop, not run live.' },
            ]}
        >
            <div className="dg-acts">
                <ul className="dg-branches dg-branches--two">
                    {WAYS.map((way) => (
                        <li key={way.title}>
                            <Node title={way.title} tone="sun">
                                {way.youDo}
                            </Node>
                            <Arrow to="down" />
                            <Node title={way.then}>{way.after}</Node>
                        </li>
                    ))}
                </ul>

                <Arrow to="down" />

                <Node title="What stays" tone="ink">
                    The receipts. They keep a hash of the words, not the words, so the record of what happened stays without
                    what was said.
                </Node>
            </div>
        </Diagram>
    );
}
