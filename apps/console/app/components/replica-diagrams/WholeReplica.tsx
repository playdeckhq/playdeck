import { Globe, Server, UserRound, UsersRound } from '@/app/components/icons';

import type { BuildState } from '@/lib/product';

import { Arrow, Diagram, Node } from '../diagrams/parts';
import { State } from '../State';

interface Part {
    title: string;
    text: string;
    state: BuildState;
    tone?: 'ink';
}

const YOU: Part[] = [
    { title: 'Your owner page', text: 'Rules, Needs you, memory and receipts.', state: 'Live' },
    { title: 'Passkey and recovery key', text: 'They open the memory. Its key is made in your browser.', state: 'Live' },
    { title: 'Telegram or Slack', text: 'Where it asks you, if you choose.', state: 'In build' },
];

const MACHINE: Part[] = [
    { title: 'The replica', text: 'Asks the model for each draft. Whatever it wants to do goes to the gate.', state: 'Live' },
    {
        title: 'The gate',
        text: 'Your rules in plain code: alone, ask first or never, with a limit a day. What they hold waits for you.',
        state: 'Live',
    },
    { title: 'Locked memory', text: 'Facts with their sources, encrypted with your key.', state: 'Live' },
    { title: 'Receipts', text: 'Every decision and act. Each line carries the hash of the line before.', state: 'Live' },
    { title: 'Public page', text: 'Where visitors talk to it. Closed until you open it.', state: 'Live' },
    { title: 'Heartbeat', text: 'Keep it awake holds it working day and night.', state: 'Live' },
];

const OUTSIDE: Part[] = [
    {
        title: 'The gateway',
        text: 'Adds the app key to each call on the way out. The app keys are never on the machine.',
        state: 'Live',
        tone: 'ink',
    },
    { title: 'The model service', text: 'Writes the drafts. It receives what each answer needs.', state: 'Live' },
    { title: 'GitHub', text: 'Connected through the gateway.', state: 'Live' },
    { title: 'Gmail, Slack and Telegram', text: 'Your mail, and more places to ask you.', state: 'In build' },
];

function Parts({ items, className }: { items: Part[]; className: string }) {
    return (
        <ul className={className}>
            {items.map((item) => (
                <li key={item.title} className={item.tone === 'ink' ? 'dg-node dg-node--ink rd-part' : 'dg-node rd-part'}>
                    <b>
                        {item.title}
                        <State value={item.state} />
                    </b>
                    <span>{item.text}</span>
                </li>
            ))}
        </ul>
    );
}

/** The replica's own computer, who reaches it, and the gateway between it and your apps. */
export function WholeReplica() {
    return (
        <Diagram
            id="the-whole-replica"
            title={['The whole replica,', 'in one picture.']}
            lead="It runs on a small cloud computer of its own. You reach it from your browser, visitors reach its public page, and everything it does outside goes through a gateway that holds the app keys."
            today={[
                {
                    state: 'Live',
                    text: 'Setup with a name and a passkey, your rules and Needs you, the locked memory, the receipts, the public page, the heartbeat that keeps it awake, and the model and GitHub through the gateway.',
                },
                {
                    state: 'In build',
                    text: 'Gmail, Telegram and Slack: the step left is connecting the mailbox, the bot and the workspace.',
                },
            ]}
        >
            <div className="rd-map">
                <div className="dg-zone dg-zone--you">
                    <h3>
                        <UserRound size={18} strokeWidth={2.2} aria-hidden="true" />
                        You
                    </h3>
                    <p className="dg-zone-sub">Your browser and your phone</p>
                    <Parts items={YOU} className="dg-stack" />
                </div>

                <div className="dg-link dg-link--in">
                    <Arrow label="your passkey signs you in" kind="both" />
                    <Arrow label="it asks, you answer" kind="both" />
                </div>

                <div className="dg-host">
                    <p>
                        <b>Whoever runs the machine</b>
                        While your memory is open they could read its key. Locked, the disk alone gives nothing away.
                    </p>
                    <Arrow to="down" kind="blocked" label="locked: nothing to read" />
                </div>

                <div className="dg-zone dg-zone--vault">
                    <h3>
                        <Server size={18} strokeWidth={2.2} aria-hidden="true" />
                        The replica’s own computer
                    </h3>
                    <p className="dg-zone-sub">A small cloud computer that works while you are away</p>
                    <Parts items={MACHINE} className="dg-pair" />
                </div>

                <div className="dg-link dg-link--out">
                    <Arrow label="every outside call, with no app key" />
                </div>

                <div className="dg-zone dg-zone--apps">
                    <h3>
                        <Globe size={18} strokeWidth={2.2} aria-hidden="true" />
                        Outside the machine
                    </h3>
                    <p className="dg-zone-sub">Reached only through the gateway</p>
                    <Parts items={OUTSIDE} className="dg-stack" />
                </div>

                <div className="dg-down dg-down--vault">
                    <Arrow to="down" kind="both" label="they talk on the public page" />
                </div>

                <div className="dg-zone rd-zone--visitors">
                    <h3>
                        <UsersRound size={18} strokeWidth={2.2} aria-hidden="true" />
                        Visitors
                    </h3>
                    <p className="dg-zone-sub">On its public page, once you open it</p>
                    <ul className="dg-pair">
                        <Node as="li" title="What they hear">
                            Only the facts you opened.
                        </Node>
                        <Node as="li" title="What they can do">
                            Leave you a note. Nothing else.
                        </Node>
                    </ul>
                </div>
            </div>
        </Diagram>
    );
}
