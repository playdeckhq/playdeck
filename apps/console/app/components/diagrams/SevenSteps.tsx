import { Arrow, Diagram } from './parts';

interface Step {
    title: string;
    you: string;
    /** The part of the system that carries the step. */
    part: string;
    vault: string;
    /** What the step leaves on Concordium, or `null` when it writes nothing. */
    chain: string | null;
}

const STEPS: Step[] = [
    {
        title: 'Sign in with your wallet',
        you: 'Connect your Concordium wallet. There is no password that we could reset.',
        part: 'wallet sign-in',
        vault: 'Checks your wallet’s signature itself, so we cannot log in as you.',
        chain: null,
    },
    {
        title: 'Prove you are a real person',
        you: 'Your wallet shows a zero-knowledge proof: verified ID, adult. No name, no passport.',
        part: 'Verify and Access',
        vault: 'Verifies the proof. Keeps no personal data.',
        chain: 'Nothing new. Your ID was issued earlier, by a Concordium identity provider.',
    },
    {
        title: 'Check the vault',
        you: 'One click: is this real sealed hardware, running the published code?',
        part: 'remote attestation',
        vault: 'Hands over its hardware proof.',
        chain: null,
    },
    {
        title: 'Create your persona',
        you: 'Give it a name, then sign once in your wallet.',
        part: 'CIS-8004 and CIS-8',
        vault: 'Creates the persona’s keys inside. They never leave.',
        chain: 'The persona is registered to your account, with the Verified badge and the vault’s key.',
    },
    {
        title: 'Connect your apps',
        you: 'Pick Notion, GitHub, Drive and so on. Approve on each one’s own page.',
        part: 'OAuth inside the vault',
        vault: 'Gets the token directly and seals it.',
        chain: 'A consent receipt: which app, which permissions, when.',
    },
    {
        title: 'Set your rules',
        you: 'For each ability: do alone, ask me first, or never. Add a daily spend limit.',
        part: 'rule engine',
        vault: 'Stores the rules. The AI cannot change them.',
        chain: 'A fingerprint of your rules.',
    },
    {
        title: 'The persona goes live',
        you: 'It reads, drafts, books and pays within your rules. You see every step.',
        part: 'receipts and off switch',
        vault: 'Runs the agent and logs every action.',
        chain: 'A proof of the action log.',
    },
];

/** From a wallet to a working persona: what you do, what the vault does, and what each step leaves on chain. */
export function SevenSteps() {
    return (
        <Diagram
            id="getting-started"
            title={['Getting started,', 'in seven steps.']}
            lead="Read each step across: what you do, what the sealed vault does with it, and what is written on Concordium."
            today={[
                { state: 'In build', text: 'Step 4 without the vault: a persona is registered on Concordium from inside the app. Run with a test key; step left: a real owner’s wallet.' },
                { state: 'Live', text: 'Step 1, wallet sign-in.' },
                { state: 'Live', text: 'The vault itself on Phala Cloud, with a proof anyone can check on the verify page.' },
                { state: 'Designed', text: 'The vault’s part in each step, and steps 2, 3, 5, 6 and 7.' },
            ]}
        >
            <div className="dg-steps">
                {/* On a wide screen this row names the three columns. Once the steps stack it is hidden, and the
                    label inside each cell takes over, so a screen reader is given the cell labels on every screen. */}
                <div className="dg-steps-head" aria-hidden="true">
                    <span />
                    <span>What you do</span>
                    <span />
                    <span>What the sealed vault does</span>
                    <span />
                    <span>What is written on Concordium</span>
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
                                <code>{step.part}</code>
                            </div>
                            <Arrow />
                            <div className="dg-cell dg-cell--vault">
                                <b className="dg-cell-label">The sealed vault</b>
                                <p>{step.vault}</p>
                            </div>
                            <Arrow />
                            <div className={step.chain === null ? 'dg-cell dg-cell--chain dg-cell--empty' : 'dg-cell dg-cell--chain'}>
                                <b className="dg-cell-label">On Concordium</b>
                                <p>{step.chain ?? 'Nothing is written.'}</p>
                            </div>
                        </li>
                    ))}
                </ol>
            </div>
        </Diagram>
    );
}
