"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, Copy, Plug } from "lucide-react";

import { useDashboard } from "@/contexts/DashboardContext";
import { messageOf } from "@/lib/concordium";
import { explorerAccount } from "@/lib/explorer";
import { CHAIN_UI } from "@/lib/chainUi";
import {
  LEVEL_WORDS,
  OUTCOME_WORDS,
  SIGN_IN_WORDS,
  addServer,
  ccdOf,
  checkServer,
  getServerCalls,
  getServers,
  refreshServer,
  removeServer,
  setClient,
  signOut,
  startSignIn,
  switchServer,
  takeSignInReturn,
  type OutsideCall,
  type OutsideServer,
  type SignIn,
  type SignInReturn,
  type SignInStatus,
  type Standing,
} from "@/lib/outsideTools";
import { WaitLine } from "@/components/ui/DotGrid";

// "Signed in" takes the accent, never green: green on these pages says a verified owner on Concordium.
const SIGN_IN_PILLS: Record<SignInStatus, string> = {
  needs_sign_in: "pd-pill pd-pill--wait",
  signed_in: "pd-pill osi-pill--in",
  sign_in_again: "pd-pill pd-pill--stop",
};
const COPIED_MS = 1800;

function StandingView({ standing }: { standing: Standing }) {
  const facts = standing.concordium;
  return (
    <div className="otl-standing">
      <b>
        Who stands behind it <span className="gtu-tag">{LEVEL_WORDS[standing.level]}</span>
      </b>
      <small>{standing.summary}</small>
      {CHAIN_UI && facts && (
        <dl className="otl-facts">
          <dt>Verified by Concordium</dt>
          <dd>
            Agent {facts.token_id}
            {facts.badge ? `, badge ${facts.badge}` : ""}, {facts.status ?? "status unknown"}
          </dd>
          {facts.owner_account && (
            <dd>
              Owner account{" "}
              <a href={explorerAccount(facts.owner_account)} target="_blank" rel="noreferrer">
                {facts.owner_account}
              </a>
            </dd>
          )}
          {facts.card_hash && <dd>Card hash {facts.card_hash}</dd>}
        </dl>
      )}
      {standing.asserted.length > 0 && (
        <dl className="otl-facts">
          <dt>{CHAIN_UI ? "Not checked by Concordium" : "The server\u2019s own word"}</dt>
          {standing.asserted.map((line) => (
            <dd key={line}>{line}</dd>
          ))}
        </dl>
      )}
      {standing.warning && <small className="otl-warning">{standing.warning}</small>}
    </div>
  );
}

function Calls({ server }: { server: OutsideServer }) {
  const [calls, setCalls] = useState<OutsideCall[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);

  useEffect(() => {
    let cancelled = false;
    getServerCalls(server.id)
      .then((loaded) => {
        if (cancelled) return;
        setCalls(loaded.calls);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading outside calls failed", cause);
        setError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [server.id, turn]);

  if (error) {
    return (
      <div className="sm-error" role="alert">
        <span>The last calls did not load. {error}</span>
        <button type="button" className="pd-btn" onClick={() => setTurn((t) => t + 1)}>
          Try again
        </button>
      </div>
    );
  }
  if (calls === null) return <WaitLine className="agt-quiet" label="Loading" />;
  if (calls.length === 0) return <p className="agt-quiet">No calls yet.</p>;
  return (
    <ul className="gtu-decisions">
      {calls.map((call) => (
        <li key={call.approval_id} className={call.outcome === "done" ? "gtu-allowed" : call.outcome === "pending" ? "" : "gtu-refused"}>
          <span>
            {call.tool ?? "A tool"}: {OUTCOME_WORDS[call.outcome] ?? call.outcome}
          </span>
          {call.at && <small>{new Date(call.at).toLocaleString()}</small>}
          {call.arguments_json && <code className="otl-args">{call.arguments_json}</code>}
          {call.reason && <small>{call.reason}</small>}
          {call.answer !== null && <small>It answered: {call.answer}</small>}
        </li>
      ))}
    </ul>
  );
}

function signInLine(server: OutsideServer, signIn: SignIn): string {
  const at = signIn.at ?? "its sign-in server";
  if (signIn.status === "signed_in") {
    return `Signed in at ${at}. Playdeck sends this sign-in only to ${server.host}, and your replica still asks you before every call.`;
  }
  // A server waiting for a client id explains itself in the form below.
  if (signIn.reason && !signIn.needs_client) return signIn.reason;
  if (signIn.status === "sign_in_again") return `Your sign-in to ${server.host} ended. Sign in again to use its tools.`;
  return `${server.host} asks you to sign in at ${at} before your replica can use its tools.`;
}

/** What to tell the owner back from a sign-in, from the server list only: anyone can link here with any text. */
function noticeOf(returned: SignInReturn, servers: OutsideServer[]): { isDone: boolean; text: string } {
  const server = servers.find((s) => s.id === returned.serverId);
  if (!server) {
    return {
      isDone: false,
      text: "This sign-in does not match one you started, or it took longer than ten minutes. Start it again.",
    };
  }
  if (returned.isDone && server.sign_in?.status === "signed_in") {
    const unread = server.tools.length === 0 ? " It listed no tools yet. Use Check again to read them." : "";
    return { isDone: true, text: `You signed in to ${server.host}.${unread}` };
  }
  return { isDone: false, text: server.sign_in?.reason ?? `The sign-in to ${server.host} did not finish. Start it again.` };
}

/** For a sign-in server that does not let Playdeck register itself: the client the owner registered there. */
function ClientForm({
  server,
  callback,
  onSaved,
  onCancel,
}: {
  server: OutsideServer;
  callback: string | null;
  onSaved: (server: OutsideServer) => void;
  /** Set when the owner is changing a client they pasted before, so the form can be closed again. */
  onCancel?: () => void;
}) {
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isCopied, setIsCopied] = useState(false);
  const at = server.sign_in?.at ?? "Its sign-in server";

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = clientId.trim();
    if (saving || !id) return;
    setSaving(true);
    setError(null);
    try {
      onSaved(await setClient(server.id, id, clientSecret.trim()));
    } catch (cause) {
      console.error("Saving a client id failed", cause);
      setError(`The client id was not saved. ${messageOf(cause)}`);
    } finally {
      setSaving(false);
    }
  }

  async function copy(value: string) {
    setError(null);
    try {
      await navigator.clipboard.writeText(value);
    } catch (cause) {
      console.error("Copying failed", cause);
      setError("That did not copy. Select the text and copy it by hand.");
      return;
    }
    setIsCopied(true);
    window.setTimeout(() => setIsCopied(false), COPIED_MS);
  }

  return (
    <form className="agt-form osi-client" onSubmit={(event) => void save(event)}>
      {onCancel ? (
        <small>Paste the client id you registered at {at}. Its return address must be this one.</small>
      ) : (
        <small>
          {at} does not let Playdeck register itself. Register Playdeck there with this return address, then paste the
          client id it gives you.
        </small>
      )}
      {callback ? (
        <div className="agt-secret">
          <code>{callback}</code>
          <button type="button" className="pd-btn" onClick={() => void copy(callback)}>
            {isCopied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            {isCopied ? "Copied" : "Copy address"}
          </button>
        </div>
      ) : (
        <small>This server has no return address set up yet, so signing in does not work here yet.</small>
      )}
      <label className="you-field">
        <span className="you-label">Client id</span>
        <input
          className="agt-input"
          value={clientId}
          onChange={(event) => setClientId(event.target.value)}
          autoComplete="off"
          spellCheck={false}
          disabled={saving}
          required
        />
      </label>
      <label className="you-field">
        <span className="you-label">Client secret, if it gave you one</span>
        <input
          className="agt-input"
          type="password"
          value={clientSecret}
          onChange={(event) => setClientSecret(event.target.value)}
          autoComplete="off"
          disabled={saving}
        />
      </label>
      <div className="agt-actions">
        <button type="submit" className="pd-btn pd-btn--primary" disabled={saving || !clientId.trim()}>
          {saving ? "Saving…" : "Save client id"}
        </button>
        {onCancel && (
          <button type="button" className="pd-btn" onClick={onCancel} disabled={saving}>
            Cancel
          </button>
        )}
      </div>
      {error && (
        <p className="sm-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** /dashboard/settings/outside-tools: MCP servers the owner added, used only with the owner's yes for each call. */
export default function OutsideToolsPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [servers, setServers] = useState<OutsideServer[] | null>(null);
  const [isAvailable, setIsAvailable] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);

  const [address, setAddress] = useState("");
  const [checked, setChecked] = useState<{ url: string; given: string; standing: Standing } | null>(null);
  const [checking, setChecking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [changingClient, setChangingClient] = useState<string | null>(null);

  const [callback, setCallback] = useState<string | null>(null);
  const [signInNotice, setSignInNotice] = useState<{ isDone: boolean; text: string } | null>(null);
  // Undefined until the address is read. Strict mode runs the effect twice, and the first run clears the address.
  const signInReturn = useRef<SignInReturn | null | undefined>(undefined);

  useEffect(() => {
    if (!userId) return;
    if (signInReturn.current === undefined) signInReturn.current = takeSignInReturn();
    let cancelled = false;
    getServers()
      .then((loaded) => {
        if (cancelled) return;
        setServers(loaded.servers);
        setIsAvailable(loaded.available);
        setCallback(loaded.sign_in_callback ?? null);
        setLoadError(null);
        if (signInReturn.current) {
          setSignInNotice(noticeOf(signInReturn.current, loaded.servers));
          signInReturn.current = null;
        }
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading outside servers failed", cause);
        setLoadError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  // A check holds only for the address it was made for.
  const isChecked = checked !== null && checked.given === address.trim();

  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const given = address.trim();
    if (checking || adding || !given) return;
    setChecking(true);
    setFormError(null);
    setChecked(null);
    try {
      const result = await checkServer(given);
      setChecked({ ...result, given });
    } catch (cause) {
      console.error("Checking an outside server failed", cause);
      setFormError(`That server was not checked. ${messageOf(cause)}`);
    } finally {
      setChecking(false);
    }
  }

  async function add() {
    if (!checked || adding) return;
    setAdding(true);
    setFormError(null);
    try {
      const added = await addServer(checked.url);
      setServers((current) => (current ? [added, ...current] : [added]));
      setAddress("");
      setChecked(null);
    } catch (cause) {
      console.error("Adding an outside server failed", cause);
      setFormError(`The server was not added. ${messageOf(cause)}`);
    } finally {
      setAdding(false);
    }
  }

  async function onRow(server: OutsideServer, act: () => Promise<OutsideServer | null>, failure: string) {
    if (busy) return;
    setBusy(server.id);
    setRowError(null);
    // What came back from a sign-in stops being true once the owner changes a server.
    setSignInNotice(null);
    try {
      const changed = await act();
      setServers((current) =>
        changed === null ? (current?.filter((s) => s.id !== server.id) ?? current) : (current?.map((s) => (s.id === changed.id ? changed : s)) ?? current),
      );
    } catch (cause) {
      console.error(failure, cause);
      setRowError(`${failure}. ${messageOf(cause)}`);
    } finally {
      setBusy(null);
    }
  }

  async function signIn(server: OutsideServer) {
    if (busy) return;
    setBusy(server.id);
    setRowError(null);
    setSignInNotice(null);
    try {
      window.location.assign(await startSignIn(server.id));
    } catch (cause) {
      console.error("Starting a sign-in failed", cause);
      setRowError(`The sign-in did not start. ${messageOf(cause)}`);
      setBusy(null);
      // A server that turned out to need a client id says so in the list read again.
      setTurn((t) => t + 1);
    }
  }

  function saved(changed: OutsideServer) {
    setServers((current) => current?.map((s) => (s.id === changed.id ? changed : s)) ?? current);
    setChangingClient(null);
  }

  function remove(server: OutsideServer) {
    const signedIn = server.sign_in && server.sign_in.status !== "needs_sign_in" ? ", and your sign-in to it is deleted" : "";
    if (!window.confirm(`Remove ${server.name}? Your replica can no longer use its tools${signedIn}.`)) return;
    void onRow(
      server,
      async () => {
        await removeServer(server.id);
        return null;
      },
      "The server was not removed",
    );
  }

  return (
    <div className="settings-main sm-page agt-page gtu-page">
      <div className="settings-header">
        <h1 className="display-s">Outside tools</h1>
        <p className="body secondary">
          Let your replica use tools from MCP servers you add. It asks you before every call.
        </p>
      </div>

      <div className="sm-seal">
        <span className="sm-seal-ico" aria-hidden="true">
          <Plug size={16} />
        </span>
        <div>
          <b>What is checked where</b>
          <small>
            {CHAIN_UI &&
              "When a server\u2019s card or Concordium\u2019s registry names an agent for it, its owner account, that it is active and its card hash are read from Concordium. Anything else is the server\u2019s own word, or only its domain. "}
            A server gets only the arguments you approve, never your memory or contacts unless you
            approve them in those arguments. A server that asks you to sign in also gets that sign-in, which Playdeck
            keeps sealed, sends to no other server and never shows your replica. Paid tools are refused.
          </small>
        </div>
      </div>

      <div className="agt-body">
        <section className="you-sec">
          <div>
            <h2 className="you-h">
              Your servers <span className="you-count">{servers?.length ?? 0}</span>
            </h2>
            <p className="you-sub">Every call waits for your approval and leaves a receipt.</p>
          </div>
          {signInNotice && (
            <p className={signInNotice.isDone ? "osi-notice" : "sm-error"} role={signInNotice.isDone ? "status" : "alert"}>
              {signInNotice.text}
            </p>
          )}
          {!isAvailable ? (
            <p className="agt-quiet">Outside tools are not set up on this server yet.</p>
          ) : loadError ? (
            <div className="sm-error" role="alert">
              <span>Your servers did not load. {loadError}</span>
              <button type="button" className="pd-btn" onClick={() => setTurn((t) => t + 1)}>
                Try again
              </button>
            </div>
          ) : servers === null ? (
            <WaitLine className="agt-quiet" label="Loading" />
          ) : servers.length === 0 ? (
            <p className="agt-quiet">No servers yet. Add one below.</p>
          ) : (
            <ul className="agt-list">
              {servers.map((server) => (
                <li key={server.id} className="gtu-gate">
                  <div className="agt-row">
                    <span className="agt-row-text">
                      <b>
                        {server.name} {!server.enabled && <span className="gtu-tag">Off</span>}
                      </b>
                      <small>
                        {server.host}, {server.tools.length} {server.tools.length === 1 ? "tool" : "tools"}. Asks you
                        every time.{CHAIN_UI && ` Spend limit ${ccdOf(server.spend_limit_micro_ccd)}.`}
                      </small>
                      <small className="gtu-target">{server.url}</small>
                    </span>
                    <button
                      type="button"
                      className="pd-btn"
                      onClick={() => void onRow(server, () => switchServer(server.id, !server.enabled), "The server was not switched")}
                      disabled={busy !== null}
                    >
                      {busy === server.id ? "Saving…" : server.enabled ? "Switch off" : "Switch on"}
                    </button>
                    <button
                      type="button"
                      className="pd-btn"
                      onClick={() => void onRow(server, () => refreshServer(server.id), "The server was not checked again")}
                      disabled={busy !== null}
                    >
                      Check again
                    </button>
                    <button type="button" className="pd-btn" onClick={() => remove(server)} disabled={busy !== null}>
                      Remove
                    </button>
                  </div>
                  {server.sign_in && (
                    <div className="osi-sign-in">
                      <span className={SIGN_IN_PILLS[server.sign_in.status]}>{SIGN_IN_WORDS[server.sign_in.status]}</span>
                      <small>{signInLine(server, server.sign_in)}</small>
                      {server.sign_in.status !== "signed_in" && !server.sign_in.needs_client && (
                        <button
                          type="button"
                          className="pd-btn pd-btn--primary"
                          onClick={() => void signIn(server)}
                          disabled={busy !== null}
                        >
                          Sign in to {server.host}
                        </button>
                      )}
                      {server.sign_in.status !== "needs_sign_in" && (
                        <button
                          type="button"
                          className="pd-btn"
                          onClick={() => void onRow(server, () => signOut(server.id), "The sign-out did not finish")}
                          disabled={busy !== null}
                        >
                          Sign out
                        </button>
                      )}
                    </div>
                  )}
                  {server.sign_in?.needs_client && <ClientForm server={server} callback={callback} onSaved={saved} />}
                  {changingClient === server.id && server.sign_in?.status !== "signed_in" && (
                    <ClientForm
                      server={server}
                      callback={callback}
                      onSaved={saved}
                      onCancel={() => setChangingClient(null)}
                    />
                  )}
                  {server.sign_in?.pasted_client_id && !server.sign_in.needs_client && changingClient !== server.id && (
                    <div className="osi-client-line">
                      <small>Playdeck signs in as the client you pasted, {server.sign_in.pasted_client_id}.</small>
                      {server.sign_in.status !== "signed_in" && (
                        <button type="button" className="gtu-more" onClick={() => setChangingClient(server.id)}>
                          Change client id
                        </button>
                      )}
                    </div>
                  )}
                  <StandingView standing={server.standing} />
                  <button
                    type="button"
                    className="gtu-more"
                    aria-expanded={opened === server.id}
                    onClick={() => setOpened((current) => (current === server.id ? null : server.id))}
                  >
                    {opened === server.id ? "Hide tools and calls" : "See tools and calls"}
                  </button>
                  {opened === server.id && (
                    <>
                      <ul className="otl-tools">
                        {server.tools.map((tool) => (
                          <li key={tool.name}>
                            <code>{tool.name}</code>
                            {tool.description && <small>{tool.description}</small>}
                          </li>
                        ))}
                      </ul>
                      <Calls server={server} />
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          {rowError && (
            <p className="sm-error" role="alert">
              {rowError}
            </p>
          )}
        </section>

        {isAvailable && (
          <section className="you-sec">
            <div>
              <h2 className="you-h">Add a server</h2>
              <p className="you-sub">
                Paste the https address of an MCP server. You see who stands behind it before anything is sent to it.
              </p>
            </div>
            <form className="agt-form" onSubmit={(event) => void check(event)}>
              <label className="you-field">
                <span className="you-label">Its address</span>
                <input
                  className="agt-input"
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                  placeholder="https://tools.example.com/mcp"
                  inputMode="url"
                  disabled={checking || adding}
                  required
                />
              </label>
              <div className="agt-actions">
                <button type="submit" className="pd-btn" disabled={checking || adding || !address.trim()}>
                  {checking ? "Checking…" : "Check who stands behind it"}
                </button>
                <button type="button" className="pd-btn pd-btn--primary" onClick={() => void add()} disabled={!isChecked || adding}>
                  {adding ? "Adding…" : "Add server"}
                </button>
              </div>
              {isChecked && checked && <StandingView standing={checked.standing} />}
              {isChecked && (
                <small className="agt-quiet">
                  Adding starts a session with the server and reads its list of tools. A server that asks you to sign in
                  is added first, and you sign in from its row. Your replica asks you before every call, and paid tools
                  are refused.
                </small>
              )}
              {formError && (
                <p className="sm-error" role="alert">
                  {formError}
                </p>
              )}
            </form>
          </section>
        )}
      </div>
    </div>
  );
}
