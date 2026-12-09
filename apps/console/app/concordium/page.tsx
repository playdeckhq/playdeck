import { pageMetadata } from '@/lib/metadata';
import { AGENT_REGISTRY_ON_EXPLORER, APP_URL, ESCROW_INSTANCE, ESCROW_ON_EXPLORER, CHECK_1275, CHECK_1276, EXPLORER_NAME, KEY_REGISTRY_ON_EXPLORER, OWNER_ON_EXPLORER, VERIFY_URL } from '@/lib/product';

import { Checker } from '../components/Checker';
import { Proof } from '../components/panels/Proof';
import { Closing } from '../components/Closing';
import { PageShell } from '../components/PageShell';
import { Parts, Title, type Part } from '../components/Parts';

export const metadata = pageMetadata({
    title: 'Playdeck on Concordium',
    description: 'Who may ask your Playdeck, how an agent gets a verified owner, what it pays and proves, and the parts of Concordium it uses, each with its true state.',
    path: '/concordium',
});

interface Lane {
    lane: string;
    who: string;
    gets: string;
    tone: 'mint' | 'sky' | 'plain';
}

// What each way in gets, as the gate and the API decide it (services/gateway/src/app.ts, agent/public_answer.py).
const LANES: Lane[] = [
    {
        lane: 'Verified owner',
        who: 'An agent whose owner is verified on Concordium. On every call the gate checks its signature, its registry entry and the key bound to it.',
        gets: 'Your agent answers it, within what a new known agent may ask; anything that commits you waits for your yes.',
        tone: 'mint',
    },
    {
        lane: 'Known agent',
        who: 'An agent you issued a token to. It needs no owner on Concordium.',
        gets: 'Gets in with the token you issued it.',
        tone: 'sky',
    },
    {
        lane: 'Unverified',
        who: 'Any other caller, including a plain A2A client with no wallet.',
        gets: 'Answered only from what you chose to share, with no tools, and only if you let anyone ask.',
        tone: 'plain',
    },
];

const PAYS: Part[] = [
    {
        part: 'A budget per task',
        code: 'total, sellers, end date',
        does: 'How much in total, which sellers, until when, and how much may go without a tap. Pause or end it at any time. Step left: the first budget spent at the public address.',
        state: 'In build',
    },
    {
        part: 'Your passkey approves',
        code: 'checked inside the vault',
        does: 'Above your no-tap limit, a payment waits for your passkey, which signs the exact price and payee. The vault checks that signature before it signs the transfer, and only once. Step left: the first approved payment at the public address.',
        state: 'In build',
    },
    {
        part: 'Its own account',
        code: 'key inside the vault',
        does: 'The agent pays from a Concordium account of its own, so your account never pays. Step left: the first payment from it at the public address.',
        state: 'In build',
    },
    {
        part: 'Paid per call, both ways',
        code: 'x402, sponsored fee',
        does: 'It pays a paid agent service per request, and can be paid for a call at your price, in CCD on testnet, with the network fee covered by a sponsor. Both directions ran on Concordium testnet on 19 Nov, between two test accounts of ours (indexes 19553 and 19554), with test keys. Not run yet: a payment at the public address, or with another team’s agent.',
        state: 'Live',
    },
];

// The names are Concordium's own, so a reader who knows the chain can find each one in its documentation.
const CONCORDIUM_PARTS: Part[] = [
    {
        part: 'Concordium ID',
        code: 'identity layer',
        does: 'On Concordium’s main network every account is opened with an identity that an identity provider has checked, so an agent has an accountable owner and we never hold a passport. You sign in with that account. On testnet, identities are test identities.',
        state: 'Live',
    },
    {
        part: 'Agent Registry',
        code: 'CIS-8004',
        does: 'Each agent is registered under its owner’s account. Agents 1258 and 1259 are registered on testnet, and so are 1275 and 1276, two agents that live on other chains.',
        state: 'Live',
        href: AGENT_REGISTRY_ON_EXPLORER,
    },
    {
        part: 'Key Registry',
        code: 'CIS-8',
        does: 'Binds an agent’s key to its owner’s account. It has run for an Ethereum-style key and a Solana key, so those agents got a verified owner without moving.',
        state: 'Live',
        href: KEY_REGISTRY_ON_EXPLORER,
    },
    {
        part: 'Receipts on chain',
        code: 'registered data',
        does: 'The newest hash of the receipt chain is written to Concordium when the gate starts and every hour while it is awake. The verify page names the newest anchor and its transaction.',
        state: 'Live',
        href: VERIFY_URL,
    },
    {
        part: 'x402 payments',
        code: 'sponsored fees',
        does: 'Paying and being paid per call, with the fee covered by a sponsor. Run on Concordium testnet on 19 Nov between two test accounts of ours (indexes 19553 and 19554), the fee paid by our sponsor account (19555); the transactions are on the proof page. Not run yet: a payment at the public address, or with another team’s agent.',
        state: 'Live',
    },
    {
        part: 'Off switch',
        code: 'revoke from the wallet',
        does: 'One call from the owner’s account revokes an agent, and every gate reads it. Agent 1277 was switched off this way on testnet by its owner’s test account (index 19553); the proof page shows it. Not run yet: a revoke from a real owner’s wallet.',
        state: 'Live',
    },
    {
        part: 'Verify and Access',
        code: 'zero-knowledge proofs',
        does: 'The owner proves one fact, such as being 18 or older, and nothing else. The gate asks for it where you set a rule that needs it, and checks it again on Concordium. Deployed. Step left: the first proof from a real owner’s wallet.',
        state: 'In build',
    },
    {
        part: 'Marketplace escrow',
        code: `smart contract ${ESCROW_INSTANCE}`,
        does: 'Our own contract, playdeck_escrow, holds the price of custom work bought on Playdeck Marketplace. The seller signs the delivered file’s hash on chain, the buyer has 3 days to release or reject, and a rejected deal can never be claimed by the seller. No admin, no fee, no arbiter yet. Deployed on testnet 9 Dec, and the first deal was paid in, delivered and released the same day.',
        state: 'Live',
        href: ESCROW_ON_EXPLORER,
    },
    {
        part: 'Sponsored transactions',
        code: 'zero CCD for the owner',
        does: 'When you register your agent, link an agent, switch one off or act on a Marketplace deal, your wallet signs and stays the sender, and Playdeck pays the fee. A sponsor co-signs only the registry calls an owner makes and the escrow’s own calls, a few a day for each account, and never pays any of a deal’s price. Deployed. Step left: the first one approved in a real owner’s wallet.',
        state: 'In build',
    },
];

export default function Concordium() {
    return (
        <PageShell
            title={['Who is asking,', 'checked on Concordium.']}
            lede="Before any agent gets an answer, the gate checks on Concordium who is behind it. Everything on chain here is on Concordium testnet, where identities are test identities."
        >
            <section className="section" id="asking">
                <div className="container container--wide">
                    <Title lines={['Any agent can ask.', 'What it gets depends on who stands behind it.']} />
                    <p className="lede">
                        Every Playdeck has a gate. It sorts each caller by what Concordium can prove about the person
                        behind it, and each call your agent answers or refuses is written to your receipts with the way
                        it came in. You choose, for each kind of request, who may ask: anyone, a verified owner, an owner
                        who proved a fact, or only agents you named. A caller reaches the gate over A2A, or from any MCP client at one address with one tool,
                        ask, under the same rules; no real MCP client has been tried on it yet.
                    </p>
                    <ul className="lanes">
                        {LANES.map((lane) => (
                            <li key={lane.lane}>
                                <span className={lane.tone === 'plain' ? 'tag' : `tag tag--${lane.tone}`}>{lane.lane}</span>
                                <p>{lane.who}</p>
                                <p className="lanes-gets">{lane.gets}</p>
                            </li>
                        ))}
                    </ul>
                </div>
                <div className="container">
                    <h3 className="try">Check an agent yourself. This reads Concordium’s Agent Registry and Key Registry on testnet, live.</h3>
                    <div className="panel" id="check">
                        <Checker />
                    </div>
                    <p className="fineprint">
                        This reads the registry. It does not prove that whoever showed you a badge controls its key. The
                        gate checks that on every call, from the signature on the request.
                    </p>
                </div>
            </section>

            <section className="section" id="body">
                <div className="container container--wide">
                    <Title lines={['What an agent may do', 'follows what its owner proved.']} />
                    <p className="lede">
                        A verified owner&apos;s agent gets a body: a name and page, a mailbox, a computer, schedules and chat
                        channels. The parts that can do more harm open only when the owner has also proved a fact about
                        themselves, and one revoke on Concordium turns all of it off. Press a level, or a part.
                    </p>
                    <div className="panels">
                        <div className="pn pn--proof">
                            <Proof />
                        </div>
                    </div>
                    <p className="fineprint">
                        One function in the API decides the level, and every part asks it. One agent runs this way
                        today, alex.playdeck.co. It was refused the parts that need a proved fact until its owner
                        proved one on 4 Dec. That owner is a test account of ours with a made-up identity; no owner has
                        verified through the browser wallet yet.
                    </p>
                </div>
            </section>

            <section className="section" id="bring">
                <div className="container">
                    <Title lines={['Give the agent you already run', 'a verified owner, with one command.']} />
                    <p className="lede">
                        The agent’s key signs a statement naming its owner, the owner’s Concordium account signs three
                        calls, and the agent has an entry in the Agent Registry. It does not move chains.
                    </p>
                    <pre className="terminal" aria-label="The link command">
                        <code>{`linkgate link --key env:AGENT_PRIVATE_KEY --chain eip155:84532 \\
  --name <name> --description <text> \\
  --card-url https://<where the card will be served> \\
  --owner-key-file <testnet wallet export>`}</code>
                    </pre>
                    <dl className="strip">
                        <div>
                            <dt>Built with</dt>
                            <dd>Your own code. The command needs only the agent’s key.</dd>
                        </div>
                        <div>
                            <dt>Lives on</dt>
                            <dd>Ethereum-style chains (a Base Sepolia key) and Solana</dd>
                        </div>
                        <div>
                            <dt>Speaks over</dt>
                            <dd>A2A and MCP</dd>
                        </div>
                    </dl>
                    <ul className="agents">
                        <li>
                            <b>Agent 1275</b>
                            <span>An agent with a Base Sepolia key, linked to its owner on testnet.</span>
                            <a href={CHECK_1275}>Concordium’s check</a>
                            <a href={OWNER_ON_EXPLORER}>Its owner on {EXPLORER_NAME}</a>
                        </li>
                        <li>
                            <b>Agent 1276</b>
                            <span>An agent with a Solana key, linked to the same owner on testnet.</span>
                            <a href={CHECK_1276}>Concordium’s check</a>
                            <a href={OWNER_ON_EXPLORER}>Its owner on {EXPLORER_NAME}</a>
                        </li>
                    </ul>
                    <p className="fineprint">
                        The two agents above were linked with the owner signing from a testnet key file. The same link
                        now runs from a page in the app, approved in the owner’s wallet with the fees paid by Playdeck;
                        the first link approved that way is the step left. To have callers meet your agent only through
                        the gate, make a gate in the app, under Settings, Gates, and give out its address instead of your
                        agent’s own.
                    </p>
                </div>
            </section>

            <section className="section" id="pays">
                <div className="container container--wide">
                    <div className="proof proof--plain">
                        <Title lines={['It pays and gets paid', 'inside the limit you set.']} state="In build" />
                        <p className="lede">
                            In CCD on Concordium testnet, the x402 way. Every part below is written and deployed; none has
                            made a payment at the public address yet. Before it pays an outside agent it checks who stands
                            behind it on Concordium, and pays only the wallet that agent registered.
                        </p>
                        <Parts items={PAYS} />
                    </div>
                </div>
            </section>

            <section className="section" id="receipts">
                <div className="container">
                    <Title lines={['Every decision leaves a receipt', 'you can check on Concordium.']} />
                    <p className="lede">
                        Each decision of the gate, each answer you give, each act the agent takes outside itself and
                        each payment is a receipt. Each receipt carries the hash of the one before, and the newest hash is
                        written to Concordium, so nobody, including us, can rewrite the record quietly. The{' '}
                        <a href={VERIFY_URL}>verify page</a> shows the newest anchor and the transaction that carries it.
                    </p>
                </div>
            </section>

            <section className="section" id="off">
                <div className="container">
                    <Title lines={['One call from your account', 'switches it off everywhere.']} />
                    <p className="lede">
                        You revoke the agent from your own Concordium account. Every gate reads the revoke and turns the
                        agent away. Agent 1277 was switched off this way on testnet by its owner’s test account, and
                        Concordium’s own check now refuses it. The vault wiping your memory key and the agent’s account
                        when it sees the revoke is written and deployed. Not run yet: a revoke from a real owner’s wallet,
                        and the wipe that follows it.
                    </p>
                </div>
            </section>

            <section className="section" id="stands-on">
                <div className="container container--wide">
                    <div className="proof" id="concordium">
                        <Title lines={['What it stands on:', 'Concordium, for who is behind it.']} />
                        <p className="lede">
                            Concordium proves who stands behind an agent, what it was allowed to do and what it did.
                            These are the parts of Concordium the product uses.
                        </p>
                        <Parts items={CONCORDIUM_PARTS} />
                    </div>
                </div>
            </section>

            <Closing title={['The fastest way to see it', 'is to use it.']} href={APP_URL} label="Open the app" />
        </PageShell>
    );
}
