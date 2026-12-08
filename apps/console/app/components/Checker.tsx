'use client';

import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';

import { checkAgent, RegistryError, ServiceReader } from '@linkgate/core';
import { Bot, ScanSearch } from '@/app/components/icons';

import { toPayload, type CheckPayload } from '@/lib/payload';

type Level = CheckPayload['level'];
type LineId = CheckPayload['lines'][number]['id'];

type State =
    | { phase: 'idle' }
    | { phase: 'loading'; query: string }
    | { phase: 'done'; result: CheckPayload }
    | { phase: 'error'; message: string };

const VERDICT: Record<Level, { stamp: string; tone: 'pass' | 'note' | 'stop'; summary: string }> = {
    verified: {
        stamp: 'Verified',
        tone: 'pass',
        summary: 'An accountable owner stands behind this agent, and its key from another chain is bound to that same owner.',
    },
    registered: {
        stamp: 'Registered',
        tone: 'pass',
        summary: 'An accountable owner stands behind this agent. It carries no key from another chain.',
    },
    broken: {
        stamp: 'Link broken',
        tone: 'stop',
        summary: 'The agent exists, but its outside key is no longer bound to the same owner.',
    },
    revoked: { stamp: 'Revoked', tone: 'stop', summary: 'This agent was switched off by its owner.' },
    not_found: { stamp: 'No record', tone: 'stop', summary: "Concordium's registry has no agent with this number or badge." },
    invalid: { stamp: 'Not a badge', tone: 'note', summary: 'Enter an agent number such as 993, or a badge string.' },
};

const LINE_TEXT: Record<LineId, { pass: string; fail: string; skipped: string }> = {
    agent_found: { pass: "Registered in Concordium's Agent Registry", fail: 'Not in the Agent Registry', skipped: 'Registry not checked' },
    agent_active: { pass: 'Status is Active', fail: 'Status is Revoked', skipped: 'Status not checked' },
    key_linked: { pass: 'Carries a key from another chain', fail: 'No outside key', skipped: 'No key from another chain' },
    binding_active: { pass: 'That key is active in the Key Registry', fail: 'That key is not active in the Key Registry', skipped: 'Key not checked' },
    same_owner: { pass: 'Key and agent belong to the same owner', fail: 'Key and agent have different owners', skipped: 'Owner not compared' },
    card_hash: { pass: 'Agent Card matches the hash pinned on chain', fail: 'Agent Card does not match its pinned hash', skipped: 'Agent Card not compared' },
};

const RECENT_COUNT = 6;
// Playdeck's own demonstration persona on testnet: registered by `scripts/testnet-register.mjs`.
const OUR_AGENT = '1258';

// The browser asks Concordium's registry service directly. One reader per page, so repeated checks reuse its cache.
const reader = new ServiceReader();

function shorten(value: string, head = 7, tail = 5): string {
    return value.length <= head + tail + 1 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`;
}

function formatDate(iso: string | undefined): string | null {
    if (iso === undefined) return null;
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return null;
    return new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
}

// Multiplying by the golden angle spreads neighbouring agent numbers across the colour wheel, so agents registered
// one after another do not look alike.
const HUE_STEP = 137;

/** The same agent always gets the same colour. */
function hueFor(tokenId: string): number {
    return Number((BigInt(tokenId) * BigInt(HUE_STEP)) % BigInt(360));
}

function AgentMark({ tokenId }: { tokenId: string | undefined }) {
    if (tokenId === undefined) {
        return (
            <span className="agent-mark agent-mark--none">
                <ScanSearch size={40} strokeWidth={1.6} />
            </span>
        );
    }
    return (
        <span className="agent-mark" style={{ '--hue': hueFor(tokenId) } as CSSProperties}>
            <Bot size={46} strokeWidth={1.6} />
        </span>
    );
}

function Pass({ result }: { result: CheckPayload }) {
    const verdict = VERDICT[result.level];
    const { agent } = result;
    const registered = formatDate(agent?.registeredAt);

    return (
        <div className={`pass pass--${verdict.tone}`}>
            <div className="pass-top">
                <span className="pass-kind">Agent pass</span>
                <span className="pass-net">Concordium testnet</span>
            </div>
            <div className="pass-body">
                <div className="pass-face" aria-hidden="true">
                    <AgentMark tokenId={agent?.tokenId} />
                </div>
                {agent === undefined ? (
                    <p className="pass-empty">{verdict.summary}</p>
                ) : (
                    <dl className="pass-fields">
                        <div>
                            <dt>Agent no.</dt>
                            <dd>{agent.tokenId}</dd>
                        </div>
                        <div>
                            <dt>Status</dt>
                            <dd>{agent.status}</dd>
                        </div>
                        <div className="pass-wide">
                            <dt>Owner account</dt>
                            <dd className="mono" title={agent.ownerAccount}>
                                {shorten(agent.ownerAccount, 10, 8)}
                            </dd>
                        </div>
                        <div className="pass-wide">
                            <dt>Key from another chain</dt>
                            <dd className="mono" title={agent.key?.address}>
                                {agent.key === undefined
                                    ? 'None'
                                    : `${agent.key.namespace}  ${agent.key.address === undefined ? agent.key.keyType : shorten(agent.key.address, 8, 6)}`}
                            </dd>
                        </div>
                        <div className="pass-wide">
                            <dt>Badge</dt>
                            <dd className="mono">{agent.badge}</dd>
                        </div>
                        {registered === null ? null : (
                            <div className="pass-wide">
                                <dt>Registered</dt>
                                <dd>{registered}</dd>
                            </div>
                        )}
                    </dl>
                )}
            </div>
            <span className={`stamp stamp--${verdict.tone}`} key={`${result.query}-${result.checkedAt}`}>
                {verdict.stamp}
            </span>
        </div>
    );
}

function Specimen({ busy }: { busy: boolean }) {
    return (
        <div className={`pass pass--blank${busy ? ' pass--busy' : ''}`}>
            <div className="pass-top">
                <span className="pass-kind">Agent pass</span>
                <span className="pass-net">Concordium testnet</span>
            </div>
            <div className="pass-body">
                <div className="pass-face" aria-hidden="true">
                    <AgentMark tokenId={undefined} />
                </div>
                <p className="pass-empty">
                    {busy ? 'Asking the chain…' : 'Nothing checked yet. Type an agent number, or pick one of the latest agents.'}
                </p>
            </div>
        </div>
    );
}

export function Checker() {
    const [state, setState] = useState<State>({ phase: 'idle' });
    const [value, setValue] = useState('');
    const [recent, setRecent] = useState<string[]>([]);
    const latestRun = useRef(0);

    // The newest registrations live on Concordium's indexer, an outside system, so they are fetched after mount.
    useEffect(() => {
        let alive = true;
        reader
            .recentRegistrations(RECENT_COUNT)
            .then((entries) => {
                if (alive) setRecent(entries.map((entry) => entry.tokenId.toString()));
            })
            .catch((error: unknown) => {
                // The chips are a shortcut. Without them the form still works, so an indexer outage only hides them.
                if (!(error instanceof RegistryError)) console.error(error);
            });
        return () => {
            alive = false;
        };
    }, []);

    async function run(query: string): Promise<void> {
        const id = query.trim();
        if (id.length === 0) return;
        latestRun.current += 1;
        const ticket = latestRun.current;
        setState({ phase: 'loading', query: id });
        try {
            const check = await checkAgent(reader, id);
            // A newer check was started while this one was in flight. Only the newest answer is shown.
            if (ticket !== latestRun.current) return;
            setState({ phase: 'done', result: toPayload(check) });
        } catch (error) {
            if (ticket !== latestRun.current) return;
            if (!(error instanceof RegistryError)) console.error(error);
            setState({ phase: 'error', message: "Concordium's registry service did not answer. Try again in a moment." });
        }
    }

    function onSubmit(event: FormEvent<HTMLFormElement>): void {
        event.preventDefault();
        void run(value);
    }

    const busy = state.phase === 'loading';
    const result = state.phase === 'done' ? state.result : null;

    return (
        <div className="checker">
            <div className="checker-ask">
                <form className="ask" onSubmit={onSubmit}>
                    <label htmlFor="agent-id">Agent number or badge</label>
                    <div className="ask-row">
                        <input
                            id="agent-id"
                            name="id"
                            inputMode="text"
                            autoComplete="off"
                            autoCapitalize="off"
                            spellCheck={false}
                            placeholder={OUR_AGENT}
                            maxLength={120}
                            value={value}
                            onChange={(event) => setValue(event.target.value)}
                        />
                        <button type="submit" className="button button--main" disabled={busy || value.trim().length === 0}>
                            {busy ? 'Checking' : 'Check agent'}
                        </button>
                    </div>
                </form>

                <div className="recent">
                    <span id="ours-label">Our own demo agent, registered on testnet</span>
                    <ul aria-labelledby="ours-label">
                        <li>
                            <button
                                type="button"
                                className="chip chip--ours"
                                onClick={() => {
                                    setValue(OUR_AGENT);
                                    void run(OUR_AGENT);
                                }}
                            >
                                #{OUR_AGENT}
                            </button>
                        </li>
                    </ul>
                </div>

                {recent.length === 0 ? null : (
                    <div className="recent">
                        <span id="recent-label">Latest agents registered on testnet</span>
                        <ul aria-labelledby="recent-label">
                            {recent.map((tokenId) => (
                                <li key={tokenId}>
                                    <button
                                        type="button"
                                        className="chip"
                                        onClick={() => {
                                            setValue(tokenId);
                                            void run(tokenId);
                                        }}
                                    >
                                        #{tokenId}
                                    </button>
                                </li>
                            ))}
                        </ul>
                    </div>
                )}

                <div className="answer" aria-live="polite">
                    {state.phase === 'error' ? <p className="answer-error">{state.message}</p> : null}
                    {result === null ? null : (
                        <>
                            <p className="answer-summary">{VERDICT[result.level].summary}</p>
                            {result.lines.length === 0 ? null : (
                                <ul className="lines">
                                    {result.lines.map((line) => {
                                        const text = LINE_TEXT[line.id];
                                        const mark = line.ok === true ? 'pass' : line.ok === false ? 'fail' : 'skip';
                                        return (
                                            <li key={line.id} className={`line line--${mark}`}>
                                                <span className="line-mark" aria-hidden="true" />
                                                <span>
                                                    {line.ok === true ? text.pass : line.ok === false ? text.fail : text.skipped}
                                                    {line.detail === undefined ? null : <small>{line.detail}</small>}
                                                </span>
                                            </li>
                                        );
                                    })}
                                </ul>
                            )}
                            {result.agent === undefined ? null : (
                                <p className="answer-raw">
                                    <a
                                        href={`https://agent-registry-mcp.concordium.com/v1/check-badge/${encodeURIComponent(result.agent.badge)}?network=testnet`}
                                        target="_blank"
                                        rel="noreferrer"
                                    >
                                        See the registry&apos;s own answer
                                    </a>
                                </p>
                            )}
                        </>
                    )}
                </div>
            </div>

            <div className="checker-pass">{result === null ? <Specimen busy={busy} /> : <Pass result={result} />}</div>
        </div>
    );
}
