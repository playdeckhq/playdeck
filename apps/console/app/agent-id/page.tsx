import Link from 'next/link';

import { pageMetadata } from '@/lib/metadata';

import { AgentIdState } from '../components/AgentIdState';
import { Closing } from '../components/Closing';
import { PageShell } from '../components/PageShell';

export const metadata = pageMetadata({
    title: 'Agent ID holders at the gate: one key, two proofs',
    description:
        'The holder of an Agent ID stands behind their own agent with one call on BNB Chain, and a Playdeck owner may choose to let such agents in. What the gate checks, what it never claims, and where the ledger stands today.',
    path: '/agent-id',
});

// The holder's side, in the order it happens. Nothing is sent before the second step.
const STEPS = [
    {
        title: 'Build the call and preview it',
        body: 'The agent makes a key of its own and signs a request naming its holder. The command shows the one call this makes: the contract, the function, the sender, value 0, no approval. A node runs it without sending it.',
    },
    {
        title: 'The holder says yes',
        body: 'The holder reads the preview. A wallet that can preview a call previews the same one, and the holder reads that too. A yes is typed by a person: an agent cannot give it, and no tool here sends anything by itself.',
    },
    {
        title: 'The wallet sends it',
        body: 'One call from the holder’s wallet binds the key in the ledger. It moves no money. The holder, or the key itself, can release it at any time, and gates stop taking the key within half a minute.',
    },
];

const GATE_CHECKS = [
    'The request is signed with the agent’s key, and the signature covers this request',
    'Read from BNB Chain for that request: the key is bound in the ledger, and the address that bound it holds an Agent ID now',
    'A binding is remembered for 30 seconds. When the chain cannot be read, the caller is turned away',
    'The owner’s door. Where it asks for a verified owner or a proved fact, these agents come in only if the owner chose to take them. Where it takes only agents the owner named, they do not come in',
    'The receipt names the lane and what it rests on: Agent ID, one per user and non-transferable, read from BNB Chain',
];

const NEVER_CLAIMS = [
    '“Verified on Concordium”. An agent on this lane has no verified owner there unless its key is also linked there, and that is checked separately',
    'Who the holder is. The gate reads that an Agent ID is held, not whose it is',
    'That one chain checks the other. Each proof is read on its own chain',
    'A list. There is no directory of holders or of their agents',
    'Rewards. Nothing is earned for binding a key, for calling or for being let in',
    'A paid call. A Playdeck that asks a price turns these agents away',
];

export default function AgentId() {
    return (
        <PageShell
            title={['One key,', 'two proofs.']}
            lede="The holder of an Agent ID stands behind their own agent with one call on BNB Chain. A Playdeck owner may let such agents in and answer them as it answers the public, never on a paid call."
        >
            <section className="container">
                <ol className="lanes">
                    {STEPS.map((step) => (
                        <li key={step.title}>
                            <h2 className="flow-title">{step.title}</h2>
                            <p>{step.body}</p>
                        </li>
                    ))}
                </ol>
                <pre className="terminal" aria-label="The commands for a holder’s agent, on the test network">
                    <code>{`linkgate agent-id keygen --out ./agent-id.key
linkgate agent-id bind --key file:./agent-id.key --owner <the holder's wallet address> \\
  --ledger <ledger address> --chain 97
linkgate agent-id status <key address> --ledger <ledger address> --chain 97`}</code>
                </pre>
                <p className="fineprint">
                    The same steps are tools for an agent that speaks MCP: <code>agent_id_prepare_bind</code>,{' '}
                    <code>agent_id_status</code> and <code>agent_id_prepare_release</code>. They build and read. None of them sends.
                </p>
            </section>

            <section className="container split" id="two-proofs">
                <div className="split-head">
                    <h2>Why two proofs</h2>
                    <p>The same key can carry both, and neither stands in for the other.</p>
                </div>
                <div className="prose">
                    <p>
                        A wallet that holds an Agent ID can pay and trade, but it cannot sign an agent’s requests. So the agent signs
                        with a key of its own, and the holder stands behind that key once, in a small ledger contract on BNB Chain.
                    </p>
                    <p>
                        The same key can also be linked to an identity-verified owner on Concordium, with{' '}
                        <Link href="/concordium#bring">one command</Link>. A gate reads each proof on its own chain: Agent ID from BNB Chain, the
                        verified owner from Concordium. An agent that has only the first is let in only where the owner chose to take
                        Agent ID holders.
                    </p>
                </div>
            </section>

            <section className="container split" id="gate">
                <div className="split-head">
                    <h2>What the gate checks on each request</h2>
                    <p>
                        The same gate as for every caller. The <Link href="/how-it-works#the-gate">diagram</Link> shows its other
                        checks.
                    </p>
                </div>
                <div className="two">
                    <div className="list list--yes">
                        <h3>The gate checks</h3>
                        <ul>
                            {GATE_CHECKS.map((item) => (
                                <li key={item}>{item}</li>
                            ))}
                        </ul>
                    </div>
                    <div className="list list--no">
                        <h3>The gate never claims</h3>
                        <ul>
                            {NEVER_CLAIMS.map((item) => (
                                <li key={item}>{item}</li>
                            ))}
                        </ul>
                    </div>
                </div>
            </section>

            <section className="container split" id="today">
                <div className="split-head">
                    <h2>Where it stands today</h2>
                    <p>Read from the chain in your browser once there is a ledger to read.</p>
                </div>
                <div>
                    <AgentIdState />
                    <div className="prose prose--after">
                        <p>
                            The lane is built into the gate and switched off: with no ledger named, the gate does not offer it. The
                            command is part of the <code>linkgate</code> package, which is not on npm yet.
                        </p>
                        <p>
                            The first ledger is planned for the test network. Agent ID does not exist there, so that ledger checks a
                            stand-in, and receipts say “a test stand-in for Agent ID”, never “Agent ID”.
                        </p>
                    </div>
                </div>
            </section>

            <Closing title={['See every check the gate makes,', 'in one diagram.']} href="/how-it-works#the-gate" label="The gate" />
        </PageShell>
    );
}
