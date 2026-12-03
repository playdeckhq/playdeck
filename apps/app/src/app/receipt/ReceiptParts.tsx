/** The parts of the receipt check that say the same on every receipt: the heading and what an anchor proves. */

export function ReceiptIntro() {
  return (
    <section className="prf-intro">
      <p className="prf-kicker">Receipt</p>
      <h1 className="prf-title">Is this receipt anchored on Concordium?</h1>
      <p className="prf-lede">
        Playdeck&apos;s gate keeps a chained record of its decisions and of the receipts handed to it, and writes the newest
        hash of that record to Concordium. Paste a receipt&apos;s hash to see whether such an anchor covers it. No account
        needed: your browser asks the gate directly.
      </p>
    </section>
  );
}

export function WhatAnAnchorProves() {
  return (
    <section className="prf-section" aria-labelledby="rcpt-proves-title">
      <h2 className="prf-h2" id="rcpt-proves-title">What an anchor proves</h2>
      <dl className="prf-honest">
        <div>
          <dt>What it proves</dt>
          <dd>
            The receipt was in the gate&apos;s record before the anchor&apos;s time, and that part of the record has not
            changed since: it still leads, link by link, to the hash written on Concordium in the anchor transaction.
          </dd>
        </div>
        <div>
          <dt>What it does not prove</dt>
          <dd>
            It does not say what the receipt records or whether its decision was right, and the link from this receipt to
            the anchored hash is checked by Playdeck&apos;s gate, not by your browser.
          </dd>
        </div>
      </dl>
    </section>
  );
}
