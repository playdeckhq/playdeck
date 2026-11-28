const CAN_CHECK = [
    'Which code runs inside the vault, from the proof the hardware gives, on the verify page',
    'That the receipts you see match the hash anchored on a public chain',
    'Who stands behind any persona or agent that contacts yours, in registries we do not run',
    'That a persona was switched off, from the revoke on chain',
];

const STILL_TRUST = [
    'The chip maker. Sealed hardware has been broken by physical attacks before',
    'Google, which holds your mail whatever we do',
    'The model to propose well. Rules and limits contain its mistakes, they do not prevent them',
    'Us, with your app tokens, your rules and the persona’s signing key, which are on our server today, encrypted with a key the server holds. Our server can also ask the vault to open your memory when the persona needs it',
    'The model service, which receives what it needs for each answer',
];

/** The honest split, shown on the home page and on the security page: what can be checked, and what rests on trust. */
export function Limits() {
    return (
        <div className="two">
            <div className="list list--yes">
                <h3>You can check today</h3>
                <ul>
                    {CAN_CHECK.map((item) => (
                        <li key={item}>{item}</li>
                    ))}
                </ul>
            </div>
            <div className="list list--no">
                <h3>You still trust</h3>
                <ul>
                    {STILL_TRUST.map((item) => (
                        <li key={item}>{item}</li>
                    ))}
                </ul>
            </div>
        </div>
    );
}
