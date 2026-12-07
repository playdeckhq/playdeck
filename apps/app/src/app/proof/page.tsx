import type { Metadata } from "next";
import Link from "next/link";
import { ExternalLink } from "@/components/ui/icons";
import { Monogram } from "@/components/ui";
import { LiveChecks } from "@/components/proof/LiveChecks";
import { CHAIN_UI } from "@/lib/chainUi";
import { TEST_IDENTITY_NOTE } from "@/lib/owner-words";
import { explorerTransaction, short } from "@/lib/proof";
import { COMPONENTS, EVIDENCE, HONESTY, MORE_LINKS, PUBLIC_CARD_HREF, REVOKED_BADGE_HREF, TOUR } from "./data";

export const metadata: Metadata = {
  title: "Proof",
  description: CHAIN_UI
    ? "Check Playdeck on Concordium in five minutes, with no wallet: the registry, the badge, the key binding, the record and the vault."
    : "Check Playdeck's sealed vault yourself, with no account.",
};

// While the chain screens are off, only what holds without Concordium stays: the vault's attestation, which Phala
// and Intel vouch for, and the record export.
const VAULT_STATUS_PATH = "/api/vault/status";
const SHOWN_TOUR = CHAIN_UI ? TOUR : TOUR.filter((step) => step.href.endsWith(VAULT_STATUS_PATH));
const SHOWN_HONESTY = CHAIN_UI ? HONESTY : HONESTY.filter((note) => note.title === "Record-keeping");

function Outbound({ href, children }: { href: string; children: React.ReactNode }) {
  const internal = href.startsWith("/") || href.startsWith("#");
  if (internal) return <Link className="prf-link" href={href}>{children}</Link>;
  return (
    <a className="prf-link" href={href} target="_blank" rel="noreferrer">
      {children}
      <ExternalLink size={13} strokeWidth={2} aria-hidden />
    </a>
  );
}

export default function ProofPage() {
  return (
    <div className="card-page prf-page">
      <main className="prf-col">
        <header className="card-top">
          <span className="card-brand">
            <Monogram size="sm" />
            <span className="card-wordmark">
              play<b>deck</b>
            </span>
          </span>
          <nav className="prf-toplinks" aria-label="More">
            <Outbound href={PUBLIC_CARD_HREF}>Demo card</Outbound>
            <Outbound href={MORE_LINKS.site}>Site</Outbound>
          </nav>
        </header>

        <section className="prf-intro">
          <p className="prf-kicker">Proof</p>
          {CHAIN_UI ? (
            <>
              <h1 className="prf-title">Check Playdeck on Concordium in five minutes.</h1>
              <p className="prf-lede">
                No wallet and no account. Most answers below come straight from Concordium to your browser; the rest say they came
                through Playdeck and link the raw evidence.
              </p>
            </>
          ) : (
            <>
              <h1 className="prf-title">Check Playdeck yourself.</h1>
              <p className="prf-lede">No account needed. Each link below opens the raw evidence.</p>
            </>
          )}
        </section>

        {SHOWN_TOUR.length > 0 && (
          <section className="prf-section" aria-labelledby="prf-tour-title">
            <h2 className="prf-h2" id="prf-tour-title">{CHAIN_UI ? "Five-minute tour" : "What you can check"}</h2>
            <ol className="prf-tour">
              {SHOWN_TOUR.map((step) => (
                <li key={step.title} className="prf-tour-step">
                  <span className="prf-tour-time">{step.minutes} min</span>
                  <div>
                    <Outbound href={step.href}>{step.title}</Outbound>
                    <p className="prf-tour-detail">{step.detail}</p>
                  </div>
                </li>
              ))}
            </ol>
            {CHAIN_UI && (
              <p className="prf-note">
                The switched-off agent&apos;s verdict: <Outbound href={REVOKED_BADGE_HREF}>agent 1277 at Concordium</Outbound>.
              </p>
            )}
            <p className="prf-note">
              Holding a receipt? <Outbound href={MORE_LINKS.receiptCheck}>Check whether an anchor covers it</Outbound>.
            </p>
          </section>
        )}

        {CHAIN_UI && (
          <section className="prf-section" aria-labelledby="prf-proves-title">
            <h2 className="prf-h2" id="prf-proves-title">What this proves</h2>
            <p className="prf-lede">
              One Concordium account owns the demo agent and can switch it off. {TEST_IDENTITY_NOTE} On the main network
              every account comes from an identity that an identity provider checked.
            </p>
          </section>
        )}

        {CHAIN_UI && <LiveChecks />}

        {CHAIN_UI && (
          <section className="prf-section" aria-labelledby="prf-parts-title">
            <h2 className="prf-h2" id="prf-parts-title">What Playdeck uses from Concordium</h2>
            <div className="prf-table-wrap">
              <table className="prf-table">
                <thead>
                  <tr>
                    <th scope="col">Concordium part</th>
                    <th scope="col">What Playdeck does with it</th>
                    <th scope="col">State</th>
                    <th scope="col">Evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {COMPONENTS.map((row) => (
                    <tr key={row.part}>
                      <th scope="row">{row.part}</th>
                      <td>{row.use}</td>
                      <td>
                        <span className={`prf-state prf-state--${row.state === "Live" ? "live" : "build"}`}>{row.state}</span>
                      </td>
                      <td>{row.evidence ? <Outbound href={row.evidence.url}>{row.evidence.label}</Outbound> : "None yet"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {CHAIN_UI && (
          <section className="prf-section" aria-labelledby="prf-evidence-title">
            <h2 className="prf-h2" id="prf-evidence-title">Evidence on chain</h2>
            <p className="prf-lede">
              Transactions on Concordium testnet, times in UTC. Each link opens the transaction on an explorer.
            </p>
            <div className="prf-table-wrap">
              <table className="prf-table">
                <thead>
                  <tr>
                    <th scope="col">When</th>
                    <th scope="col">What happened</th>
                    <th scope="col">Amount</th>
                    <th scope="col">Who decided</th>
                    <th scope="col">Transaction</th>
                  </tr>
                </thead>
                <tbody>
                  {EVIDENCE.map((row) => (
                    <tr key={row.transaction}>
                      <td className="prf-nowrap">{row.when}</td>
                      <td>{row.what}</td>
                      <td className="prf-nowrap">{row.amount ?? ""}</td>
                      <td>{row.decidedBy}</td>
                      <td>
                        <Outbound href={explorerTransaction(row.transaction)}>
                          <code>{short(row.transaction, 6)}</code>
                        </Outbound>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="prf-note">
              The owner account behind every agent on this page: <Outbound href={MORE_LINKS.ownerAccount}>on the explorer</Outbound>.
              All registered agents: <Outbound href={MORE_LINKS.agentRegistry}>the Agent Registry contract</Outbound>.
            </p>
          </section>
        )}

        {SHOWN_HONESTY.length > 0 && (
          <section className="prf-section" aria-labelledby="prf-honest-title">
            <h2 className="prf-h2" id="prf-honest-title">Honesty notes</h2>
            <dl className="prf-honest">
              {SHOWN_HONESTY.map((note) => (
                <div key={note.title}>
                  <dt>{note.title}</dt>
                  <dd>{note.body}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}
      </main>
    </div>
  );
}
