const CAN_CHECK = [
    'Which code runs inside the vault, from the proof the hardware gives',
    'That your tokens are released only to that code',
    'Every permission and action, as a receipt anchored on chain',
    'Who stands behind any persona or agent that contacts yours',
];

const STILL_TRUST = [
    'The chip maker. Sealed hardware has been broken by physical attacks before',
    'Google, which holds your mail whatever we do',
    'The model. Rules and limits contain mistakes, they do not prevent them',
    'Us, to keep the service running. We cannot read your data, but we can go down',
];

/** The honest split, shown on the home page and on the security page: what can be checked, and what rests on trust. */
export function Limits() {
    return (
        <div className="two">
            <div className="list list--yes">
                <h3>You will be able to check</h3>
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
