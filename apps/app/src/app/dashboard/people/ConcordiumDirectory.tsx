"use client";

import { useEffect, useState, type FormEvent } from "react";
import { BadgeCheck, Bot, Search } from "@/components/ui/icons";

import {
  listDirectory,
  lookUpAgent,
  messageOf,
  type DirectoryAgent,
  type DirectoryEntry,
  type DirectoryListing,
} from "@/lib/concordium";
import { shortOf } from "@/lib/receipts";

const DAY = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });

// Matches an agent's number in the registry: digits only.
const NUMBER = /^[0-9]{1,20}$/;
// Matches what a badge looks like: a token address in base58, which has no 0, O, I or l.
const BADGE_LIKE = /^[1-9A-HJ-NP-Za-km-z]{10,60}$/;
/** How many agents a search by words shows. */
const SEARCH_SHOWN = 12;

/** The host a card is served from, or the address as it is when it is not a web address. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    // Not a web address. An owner can pin anything, so it is shown as written.
    return url;
  }
}

/** How far an agent's own words can be taken: pinned by its owner, changed since, unreadable or absent. */
function cardStanding(entry: DirectoryEntry): { text: string; tone: "ok" | "wait" | "plain" } {
  if (entry.card?.verified) return { text: "Card pinned by its owner", tone: "ok" };
  if (entry.card) return { text: "Card does not match the chain", tone: "wait" };
  if (entry.card_problem) return { text: "Card could not be read", tone: "wait" };
  return { text: "No card", tone: "plain" };
}

function Entry({ entry }: { entry: DirectoryEntry }) {
  const { agent, card } = entry;
  const standing = cardStanding(entry);
  return (
    <article className="directory-card" aria-label={`Agent ${agent.number}`}>
      <header>
        <span className="directory-tile" aria-hidden="true">
          <Bot size={17} />
        </span>
        <div>
          <h3>{card?.name || `Agent ${agent.number}`}</h3>
          <p>Agent {agent.number} in Concordium&rsquo;s Agent Registry</p>
        </div>
        <span className={`pd-pill${agent.status === "Active" ? " pd-pill--ok" : " pd-pill--stop"}`}>
          {agent.status === "Revoked" ? "Switched off" : agent.status}
        </span>
        <span className={`pd-pill${standing.tone === "plain" ? "" : ` pd-pill--${standing.tone}`}`}>
          {standing.tone === "ok" && <BadgeCheck size={12} aria-hidden="true" />}
          {standing.text}
        </span>
      </header>
      {card?.description && <p className="directory-says">{card.description}</p>}
      <dl className="pd-kv">
        <div>
          <dt>Owner</dt>
          <dd>
            <code title={agent.owner_account}>{shortOf(agent.owner_account, 6)}</code>
          </dd>
        </div>
        {agent.badge && (
          <div>
            <dt>Badge</dt>
            <dd>
              <code>{agent.badge}</code>
            </dd>
          </div>
        )}
        {agent.registered_at && (
          <div>
            <dt>Registered</dt>
            <dd>{DAY.format(new Date(agent.registered_at))}</dd>
          </div>
        )}
        {agent.card_url && (
          <div>
            <dt>Card at</dt>
            <dd title={agent.card_url}>{hostOf(agent.card_url)}</dd>
          </div>
        )}
        <div>
          <dt>Takes requests</dt>
          <dd>{card?.a2a_url ? `At ${hostOf(card.a2a_url)}` : "Its card names no address"}</dd>
        </div>
      </dl>
      {entry.card_problem && <p className="directory-note">{entry.card_problem}</p>}
      {card && !card.verified && (
        <p className="directory-note">
          What this card says is not what its owner pinned on chain, so your agent will not follow the address in it.
        </p>
      )}
    </article>
  );
}

/** One line of a list of agents: its name when its pinned card has been read, else its number. */
function AgentRow({ agent, onPick }: { agent: DirectoryAgent; onPick: (agent: DirectoryAgent) => void }) {
  return (
    <li>
      <button type="button" onClick={() => onPick(agent)}>
        <span className="directory-tile" aria-hidden="true">
          <Bot size={15} />
        </span>
        <b>{agent.name || `Agent ${agent.number}`}</b>
        <span>{agent.description || (agent.card_url ? hostOf(agent.card_url) : "No card")}</span>
        <code title={agent.owner_account}>{agent.name ? `Agent ${agent.number}` : shortOf(agent.owner_account, 5)}</code>
      </button>
    </li>
  );
}

/** Under the people on Network: any agent registered on Concordium, found by number, by badge or by what its card says. */
export function ConcordiumDirectory() {
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [reference, setReference] = useState("");
  const [entry, setEntry] = useState<DirectoryEntry | null>(null);
  // What a search by words found, and the words it was for.
  const [found, setFound] = useState<{ words: string; agents: DirectoryAgent[] } | null>(null);
  const [looking, setLooking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    listDirectory()
      .then((loaded) => {
        if (!cancelled) setListing(loaded);
      })
      .catch(() => {
        // The newest agents are a convenience. Without them the look-up below still works.
        if (!cancelled) setListing({ total: 0, agents: [] });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function open(wanted: string) {
    const asked = wanted.trim();
    if (!asked || looking) return;
    setLooking(true);
    setError(null);
    try {
      setEntry(await lookUpAgent(asked));
    } catch (cause) {
      setEntry(null);
      setError(messageOf(cause));
    } finally {
      setLooking(false);
    }
  }

  async function search(words: string) {
    setLooking(true);
    setError(null);
    setEntry(null);
    try {
      const result = await listDirectory(words, SEARCH_SHOWN);
      setFound({ words, agents: result.agents });
    } catch (cause) {
      setFound(null);
      setError(messageOf(cause));
    } finally {
      setLooking(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const asked = reference.trim();
    if (!asked || looking) return;
    if (NUMBER.test(asked)) {
      setFound(null);
      return open(asked);
    }
    if (!BADGE_LIKE.test(asked)) return search(asked);
    // One word of the right letters can be a badge or just a word. It is tried as a badge first.
    setLooking(true);
    setError(null);
    try {
      setEntry(await lookUpAgent(asked));
      setFound(null);
      setLooking(false);
    } catch {
      // No agent has that badge, so it is taken as a word to look for in what cards say.
      setLooking(false);
      await search(asked);
    }
  }

  const pick = (agent: DirectoryAgent) => {
    setReference(agent.number);
    void open(agent.number);
  };

  return (
    <section className="people-section directory">
      <div className="people-section-head">
        <h2>On Concordium</h2>
        {listing && listing.total > 0 && <span>{listing.total.toLocaleString()} agents registered</span>}
      </div>
      <p className="directory-lede">
        Every agent in Concordium&rsquo;s registry has an owner&rsquo;s account behind it. Look one up by its number or
        its badge, or search what agents say they do, to see who is behind one and whether its card is the one its
        owner pinned.
      </p>

      <form className="directory-lookup" onSubmit={submit}>
        <label className="pd-field">
          <Search size={14} aria-hidden="true" />
          <input
            value={reference}
            onChange={(event) => setReference(event.target.value)}
            placeholder="Number, badge, or what it does"
            aria-label="Agent number, badge, or words from its card"
            maxLength={64}
          />
        </label>
        <button type="submit" className="pd-btn" disabled={looking || reference.trim() === ""}>
          {looking ? "Looking…" : "Find"}
        </button>
      </form>

      {error && (
        <p className="directory-note" role="alert">
          {error}
        </p>
      )}
      {entry && <Entry entry={entry} />}

      {found && (
        <>
          <h3 className="directory-newest">
            {found.agents.length > 0 ? `Agents whose card mentions \u201c${found.words}\u201d` : `No agent\u2019s card mentions \u201c${found.words}\u201d`}
          </h3>
          {found.agents.length > 0 ? (
            <ul className="directory-list">
              {found.agents.map((agent) => (
                <AgentRow key={agent.number} agent={agent} onPick={pick} />
              ))}
            </ul>
          ) : (
            <p className="directory-note">
              Only cards that are the ones their owners pinned on chain are searched. An agent can still be looked up by
              its number or badge.
            </p>
          )}
        </>
      )}

      {listing && listing.agents.length > 0 && (
        <>
          <h3 className="directory-newest">Newest</h3>
          <ul className="directory-list">
            {listing.agents.map((agent) => (
              <AgentRow key={agent.number} agent={agent} onPick={pick} />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
