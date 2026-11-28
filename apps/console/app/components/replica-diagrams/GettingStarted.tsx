import { Arrow, Diagram } from '../diagrams/parts';

interface Step {
    title: string;
    you: string;
    replica: string;
    /** What the step leaves on the replica's disk, or `null` when it keeps nothing new. */
    kept: string | null;
}

const STEPS: Step[] = [
    {
        title: 'Run one command',
        you: 'On your laptop. It makes the replica’s computer, starts the replica on it and opens its setup page.',
        replica: 'Makes a one-time setup code and keeps it in a file on the machine.',
        kept: 'The setup code, until there is an owner.',
    },
    {
        title: 'Open the setup page',
        you: 'The same command reads the code on the machine and puts it in the page for you, in the part of the address a browser never sends.',
        replica: 'Takes the code as proof that you run the machine: whoever can read it becomes the owner. Ten wrong tries and it makes a new code.',
        kept: null,
    },
    {
        title: 'Give a name and make a passkey',
        you: 'No account and no password. Your device checks it is you before it makes the passkey.',
        replica: 'Checks the passkey was made for its own address, writes you down as the owner and deletes the setup code.',
        kept: 'Your name, your passkey’s public key and the address it was made for.',
    },
    {
        title: 'Write down your recovery key',
        you: 'Your browser makes the key to the memory and shows it as 52 letters. Keep them somewhere safe.',
        replica: 'Locks a new memory with that key, then opens it for a day so you can start.',
        kept: 'The memory, encrypted, and a copy of the key only your passkey can open. Never the key itself.',
    },
    {
        title: 'Connect your apps',
        you: 'At the gateway: a model service and GitHub, and Gmail, Slack or Telegram if you want them.',
        replica: 'Finds the connections there. Each call goes through the gateway, which adds the app key.',
        kept: 'No app key.',
    },
    {
        title: 'Give it a head start',
        you: 'Point it at your own GitHub, LinkedIn or X, then tick the facts you want it to keep.',
        replica: 'Reads the page once. A fact taken from running text must quote words that are on the page.',
        kept: 'Only the facts you ticked, each with its source, in the locked memory.',
    },
];

/** From one command to a working replica: what you do, what the replica does, and what each step leaves on its disk. */
export function GettingStarted() {
    return (
        <Diagram
            id="getting-started"
            title={['Getting started,', 'in six steps.']}
            lead="Read each step across: what you do, what the replica does with it, and what it keeps on its disk."
            today={[
                {
                    state: 'Live',
                    text: 'Setup with a name and a passkey, the recovery key, the model and GitHub through the gateway, and the head start from your own GitHub, LinkedIn or X, first read live on 25 November.',
                },
                {
                    state: 'In build',
                    text: 'Gmail, Telegram and Slack: the step left is connecting the mailbox, the bot and the workspace.',
                },
            ]}
        >
            <div className="dg-steps">
                {/* On a wide screen this row names the three columns. Once the steps stack it is hidden, and the
                    label inside each cell takes over, so a screen reader is given the cell labels on every screen. */}
                <div className="dg-steps-head" aria-hidden="true">
                    <span />
                    <span>What you do</span>
                    <span />
                    <span>What the replica does</span>
                    <span />
                    <span>What it keeps</span>
                </div>
                <ol>
                    {STEPS.map((step, index) => (
                        <li key={step.title}>
                            <span className="dg-num" aria-hidden="true">
                                {index + 1}
                            </span>
                            <div className="dg-cell dg-cell--you">
                                <h3>{step.title}</h3>
                                <p>{step.you}</p>
                            </div>
                            <Arrow />
                            <div className="dg-cell dg-cell--vault">
                                <b className="dg-cell-label">The replica</b>
                                <p>{step.replica}</p>
                            </div>
                            <Arrow />
                            <div className={step.kept === null ? 'dg-cell dg-cell--empty' : 'dg-cell rd-cell--kept'}>
                                <b className="dg-cell-label">It keeps</b>
                                <p>{step.kept ?? 'Nothing new.'}</p>
                            </div>
                        </li>
                    ))}
                </ol>
            </div>
        </Diagram>
    );
}
