import { Globe, Landmark, LockKeyhole, UserRound } from '@/app/components/icons';

import { Arrow, Diagram, Node } from './parts';

interface Box {
    title: string;
    code?: string;
    text: string;
}

const YOU: Box[] = [
    { title: 'Dashboard', text: 'Chat, approvals and the activity feed.' },
    { title: 'Vault checker', text: 'Checks the vault’s proof before you connect anything.' },
    { title: 'Concordium wallet', text: 'Holds your verified ID and your keys. You sign with it.' },
];

const VAULT: Box[] = [
    { title: 'Front door', text: 'Login and API. HTTPS ends inside the vault, so nobody in between can read it.' },
    { title: 'Agent', text: 'The agent and its tools: research, mail, files and calls to other agents.' },
    { title: 'Rule engine', text: 'Your rules decide every action: do alone, ask you first, or never.' },
    { title: 'Token vault', text: 'App tokens, encrypted with a key that never leaves the chip. The disk holds ciphertext only.' },
    { title: 'Chain watcher', text: 'Watches Concordium. If you revoke the agent, it wipes the tokens and stops.' },
    { title: 'Private AI model', text: 'Runs in its own sealed machine, so no model provider reads your mail.' },
    { title: 'Receipt writer', text: 'Signs a tamper-evident log entry for every decision and action.' },
    { title: 'Keys born inside', text: 'The agent’s signing keys are created in the vault. Nobody ever sees them.' },
];

const OUTSIDE: Box[] = [
    { title: 'Gmail', text: 'Read, search, send.' },
    { title: 'Google Calendar', text: 'Read events, add and remove them.' },
    { title: 'Google Drive', text: 'Read the files it creates.' },
    { title: 'Other agents and paid services', text: 'On any chain. They check your badge, you check theirs. Paid through x402.' },
];

const CHAIN: Box[] = [
    {
        title: 'Identity layer',
        text: 'A real, ID-checked person stands behind each account. Zero-knowledge proofs keep the details private.',
    },
    {
        title: 'Agent Registry',
        code: 'CIS-8004',
        text: 'Your agent is owned by your account. It carries the Verified by Concordium badge and the fingerprint of the vault’s code.',
    },
    { title: 'Key Registry', code: 'CIS-8', text: 'Binds the agent’s key to your verified account.' },
    { title: 'Receipts', text: 'Hashes of your consents and of the action log. Never the content.' },
    { title: 'Payments', text: 'Transfers through x402. Fees are sponsored, so the agent needs no gas.' },
];

function Boxes({ items, className }: { items: Box[]; className: string }) {
    return (
        <ul className={className}>
            {items.map((item) => (
                <Node key={item.title} as="li" title={item.title} {...(item.code === undefined ? {} : { code: item.code })}>
                    {item.text}
                </Node>
            ))}
        </ul>
    );
}

/** The four places anything is held, and what crosses between them. */
export function WhoHoldsWhat() {
    return (
        <Diagram
            id="who-holds-what"
            title={['Who holds what,', 'in four zones.']}
            lead="The design: secrets exist only inside the sealed vault. You hold the keys that sign for you, your apps stay where they are, and Concordium is the public notary under all of it. Today the vault holds two of those keys; the line under the drawing says which."
            today={[
                { state: 'Live', text: 'The Agent Registry and Key Registry on Concordium testnet, with agents registered in them, among them agent 1259, the live agent at alex.playdeck.co.' },
                { state: 'Live', text: 'The vault on Phala Cloud, its proof on the verify page, and the two keys it holds today: your memory key and the agent’s own account. To save machine time it is stopped between demos.' },
                { state: 'In build', text: 'Registering from a real owner’s wallet, paying and being paid at the public address, and app tokens moving into the vault.' },
                { state: 'Designed', text: 'The rest of the vault as drawn: the front door, rules, receipts and the model inside it.' },
            ]}
        >
            <div className="dg-map">
                <div className="dg-zone dg-zone--you">
                    <h3>
                        <UserRound size={18} strokeWidth={2.2} aria-hidden="true" />
                        You
                    </h3>
                    <p className="dg-zone-sub">Your browser and your wallet</p>
                    <Boxes items={YOU} className="dg-stack" />
                </div>

                <div className="dg-link dg-link--in">
                    <Arrow label="HTTPS into the vault" />
                    <Arrow label="checks the vault’s proof" kind="both" />
                </div>

                <div className="dg-host">
                    <p>
                        <b>Developers and the cloud host</b>
                        They run the machine. They cannot look inside it.
                    </p>
                    <Arrow to="down" kind="blocked" label="no access" />
                </div>

                <div className="dg-zone dg-zone--vault">
                    <h3>
                        <LockKeyhole size={18} strokeWidth={2.2} aria-hidden="true" />
                        The sealed vault
                    </h3>
                    <p className="dg-zone-sub">A confidential machine on Phala Cloud, sealed by the chip (Intel TDX)</p>
                    <Boxes items={VAULT} className="dg-pair" />
                </div>

                <div className="dg-link dg-link--out">
                    <Arrow label="uses your token" />
                    <Arrow label="signed messages" kind="both" />
                </div>

                <div className="dg-zone dg-zone--apps">
                    <h3>
                        <Globe size={18} strokeWidth={2.2} aria-hidden="true" />
                        Your apps and the outside
                    </h3>
                    <p className="dg-zone-sub">Everything the agent reaches</p>
                    <Boxes items={OUTSIDE} className="dg-stack" />
                </div>

                <div className="dg-down dg-down--you">
                    <Arrow to="down" label="You sign: register the agent, consent, revoke" />
                </div>
                <div className="dg-down dg-down--vault">
                    <Arrow to="down" kind="both" label="The vault anchors its proofs and watches for a revoke" />
                </div>
                <div className="dg-down dg-down--apps">
                    <Arrow to="down" kind="both" label="Pays and is paid" />
                </div>

                <div className="dg-zone dg-zone--chain">
                    <h3>
                        <Landmark size={18} strokeWidth={2.2} aria-hidden="true" />
                        Concordium
                    </h3>
                    <p className="dg-zone-sub">The public notary. Anyone can read it and nobody can edit it</p>
                    <Boxes items={CHAIN} className="dg-five" />
                </div>
            </div>
        </Diagram>
    );
}
