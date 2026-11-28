import { Arrow, Diagram, Node, Notes, type Note } from '../diagrams/parts';

const NOTES: Note[] = [
    {
        title: 'Kept readable on purpose',
        text: 'Facts you opened stay readable, so it can answer visitors while your memory is locked. A draft that is not mail waits readable until you decide. Receipts hold a hash of the words, not the words.',
    },
    {
        title: 'Why a key and not a password',
        text: 'A typed password could be guessed from a stolen disk. The key is 32 random bytes, so guessing it is out of reach.',
    },
    {
        title: 'The Playdeck app',
        text: 'The earlier Playdeck app keeps the key to your memory in a vault on Phala Cloud. Intel TDX keeps the vault’s memory closed to the host, and the hardware signs which code is inside.',
    },
];

/** Where the memory key, the app keys and your words are held, and who could read each. */
export function WhoHolds() {
    return (
        <Diagram
            id="who-holds-what"
            title={['Who holds what,', 'and who could read it.']}
            lead="The key to the memory is made in your browser. The machine never writes it to disk: it holds it in RAM only while your memory is open. The app keys stay at the gateway."
            today={[
                {
                    state: 'Live',
                    text: 'The memory locked with a key made in your browser, opened by passkey or recovery key, and the model reached through the gateway.',
                },
                {
                    state: 'Live',
                    text: 'For the Playdeck app, its vault on Phala holding the key to your memory. To save machine time it is off between demos until 8 December.',
                },
            ]}
        >
            <div className="dg-acts">
                <div className="dg-flow">
                    <Node title="Your browser" tone="sun">
                        Makes the key to the memory: 32 random bytes, on your device.
                    </Node>
                    <Arrow />
                    <Node title="Your passkey and recovery key" tone="sun">
                        The recovery key is that key, written down by you. The machine keeps a copy only your passkey can
                        open.
                    </Node>
                </div>

                <Arrow to="down" label="opens the memory for the hours you choose" />

                <Node title="The replica’s own computer" tone="ink">
                    Open, the key is in its RAM until you lock it, the hours run out or it restarts. Locked, what it
                    knows of you and every draft that answers a mail are encrypted on its disk.
                </Node>

                <ul className="dg-branches">
                    <li>
                        <Arrow to="down" label="each outside call" />
                        <Node title="The gateway">
                            Holds the app keys and adds them on the way out. Every call passes through it.
                        </Node>
                    </li>
                    <li>
                        <Arrow to="down" label="asks for each draft" />
                        <Node title="The model service">
                            Receives what each answer needs: the words to answer and the facts that fit them.
                        </Node>
                    </li>
                    <li>
                        <Arrow to="down" kind="blocked" label="locked: nothing to read" />
                        <Node title="Whoever runs the machine">
                            While the memory is open they could read its key. Locked, the disk alone gives nothing away.
                        </Node>
                    </li>
                </ul>
            </div>

            <Notes items={NOTES} />
        </Diagram>
    );
}
