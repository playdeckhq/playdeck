import Link from 'next/link';

import { pageMetadata } from '@/lib/metadata';
import { FEATURE_GROUPS } from '@/lib/product';

import { Closing } from '../components/Closing';
import { FeatureRows, Standing } from '../components/Features';
import { Limits } from '../components/Limits';
import { PageShell } from '../components/PageShell';

export const metadata = pageMetadata({
    title: 'Security at Playdeck: the sealed vault, and what you still trust',
    description:
        'How the sealed vault keeps your persona closed to us, what you can check for yourself, what you still have to trust, what is built so far, and how to report a vulnerability.',
    path: '/security',
});

const KEPT_OUT = [
    'The cloud host, which runs the machine but cannot read its memory',
    'Us. We run the service and still have no way into the machine',
    'A model provider, because the model runs in sealed hardware too',
    'Anyone who copies the database. It holds ciphertext, and the key never leaves the chip',
];

const PASS_PROVES = [
    'The caller holds the key right now',
    'That key is bound to a Concordium account, and the binding is still active',
    'On Concordium’s main network, that the account was opened with an identity an identity provider checked. On testnet, where the gate runs today, identities are test ones',
    'The agent is registered and Active',
];

const PASS_DOES_NOT = [
    'That the agent behaves well. It says who answers for it, not what it will do',
    'That the key was not stolen',
    'Anything newer than a minute. Lookups are cached for 60 seconds, so a revoke takes that long to bite',
    'A caller that signs with a smart-contract wallet. Those are not supported',
];

const VAULT = FEATURE_GROUPS.find((group) => group.id === 'vault');

export default function Security() {
    return (
        <PageShell
            title={['Security,', 'and what you still have to trust.']}
            lede="Playdeck is designed so that we cannot read what your persona holds. This page says how, what you can check for yourself, and how much of it is built."
        >
            <section className="container split" id="vault">
                <div className="split-head">
                    <h2>The sealed vault</h2>
                    <p>Built, and run on Phala Cloud with a proof that checks out. Your app keys are not in it yet.</p>
                </div>
                <div>
                    <div className="prose">
                        <p>
                            The vault runs inside a confidential machine on Phala Cloud. The chip, Intel TDX, keeps the
                            machine’s memory closed to everything outside it. The vault is built and has run there; the
                            persona, your rules and the tokens to your apps move into it next. Until then it is started for
                            tests and demos.
                        </p>
                        <p>
                            What runs inside is our code, carried in the published compose file on a base image pinned by its
                            digest, so the code that runs is exactly the code that was published. Still a design: a contract
                            that decides which code may be given the keys, owned by a timelock, so the code cannot be swapped
                            without days of public notice.
                        </p>
                    </div>
                    <div className="list list--yes list--after">
                        <h3>Who the design keeps out</h3>
                        <ul>
                            {KEPT_OUT.map((item) => (
                                <li key={item}>{item}</li>
                            ))}
                        </ul>
                    </div>
                    {VAULT === undefined ? null : <FeatureRows items={VAULT.items} />}
                </div>
            </section>

            <section className="container split" id="limits">
                <div className="split-head">
                    <h2>What you can check, and what you still trust</h2>
                    <p>Sealed hardware moves trust. It does not remove it.</p>
                </div>
                <div>
                    <Limits />
                    <div className="prose prose--after">
                        <p>
                            The first list is what the finished design lets you verify without asking us. The second is what
                            no design of ours can take away: someone with physical access to the machine can attack sealed
                            hardware, the published code can have bugs, and your apps hold your data whatever we do.
                        </p>
                        <p>
                            Check the address of this site before you sign anything, and read what your wallet asks you to sign.
                        </p>
                    </div>
                </div>
            </section>

            <section className="container split" id="gate">
                <div className="split-head">
                    <h2>What a pass at the gate proves</h2>
                    <p>
                        The gate checks who is calling a persona. It is built and tested, and runs on our own machine. The{' '}
                        <Link href="/how-it-works#the-gate">diagram</Link> shows each check.
                    </p>
                </div>
                <div className="two">
                    <div className="list list--yes">
                        <h3>A pass proves</h3>
                        <ul>
                            {PASS_PROVES.map((item) => (
                                <li key={item}>{item}</li>
                            ))}
                        </ul>
                    </div>
                    <div className="list list--no">
                        <h3>A pass does not prove</h3>
                        <ul>
                            {PASS_DOES_NOT.map((item) => (
                                <li key={item}>{item}</li>
                            ))}
                        </ul>
                    </div>
                </div>
            </section>

            <section className="container split" id="standing">
                <div className="split-head">
                    <h2>Where each part stands</h2>
                    <p>The parts that security rests on, sorted by how far along they are.</p>
                </div>
                <div>
                    <Standing groups={['owner', 'vault', 'record']} />
                    <div className="prose prose--after">
                        <p>
                            Everything on chain is on Concordium testnet, and there are no users yet. The{' '}
                            <Link href="/features">features page</Link> says what each part does.
                        </p>
                    </div>
                </div>
            </section>

            <section className="container split" id="report">
                <div className="split-head">
                    <h2>Report a vulnerability</h2>
                </div>
                <div className="prose">
                    <p>
                        Write to <a href="mailto:sahil@playdeck.co?subject=Security%20report">sahil@playdeck.co</a>. Say what you
                        found, how to reproduce it and what it puts at risk. Please give us the chance to fix it before you
                        publish it.
                    </p>
                    <p>
                        What is public today is this website, the agent checker on it, and the registry entries of two
                        personas and two linked agents on Concordium testnet. The rest runs on our own machine or is not
                        built yet. A flaw in the
                        design itself is just as welcome as a flaw in the code.
                    </p>
                </div>
            </section>

            <Closing title={['See where every secret sits,', 'in one diagram.']} href="/how-it-works#who-holds-what" label="Who holds what" />
        </PageShell>
    );
}
