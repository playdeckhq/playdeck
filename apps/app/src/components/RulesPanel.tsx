"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AtSign, CalendarClock, CalendarPlus, Coins, Globe, Lock, Mail, Megaphone, Terminal, type LucideIcon } from "lucide-react";

import { apiGet, apiPut } from "@/lib/api";
import { CHAIN_UI } from "@/lib/chainUi";
import { WaitLine } from "@/components/ui/DotGrid";

type Mode = "ask" | "alone" | "never";

type OwnSends = "show" | "send";

interface RulesAnswer {
  rules: Record<string, string>;
  abilities: { key: string; modes: string[] }[];
  own_sends: OwnSends;
}

const OWN_SENDS_LABEL: Record<OwnSends, string> = {
  show: "Show me first",
  send: "Send at once",
};

/** A level of proof the owner reaches on Concordium: a verified owner, or one who also proved the fact "adult". */
type Proof = "verified" | "facts";

interface AbilityWords {
  icon: LucideIcon;
  name: string;
  does: string;
  /** The most this page ever offers for the ability. It narrows what the server offers and can never widen it. */
  modes?: readonly Mode[];
  /**
   * The proof the act needs before any rule counts. The tool behind it asks the owner's level first and refuses below
   * it (services/api/agent/power.py decides the level). Absent for an act that is open at every level.
   */
  needs?: Proof;
}

const PROOF_WORDS: Record<Proof, string> = {
  verified: "Needs a verified owner",
  facts: "Needs a proved fact",
};

// Settings, Verified owner: where the owner verifies and where they prove a fact.
const PROOF_HREF = "/dashboard/settings/identity";

// The server says which abilities exist and which answers each allows. This is how each one is shown.
// An ability the server adds later and this list does not know is left out until it has words.
const WORDS: Record<string, AbilityWords> = {
  meetings: {
    icon: CalendarClock,
    name: "Propose a meeting",
    does: "Offer someone a time in your name. They still have to accept, and you can cancel.",
  },
  calendar: {
    icon: CalendarPlus,
    name: "Change your calendar",
    does: "Add an event to your calendar, or remove one.",
  },
  mail: {
    icon: Mail,
    name: "Send mail",
    does: "Send an email from your address.",
  },
  posts: {
    icon: Megaphone,
    name: "Post or message on social apps",
    does: "Post, or send a direct message, on X or LinkedIn.",
  },
  payments: {
    icon: Coins,
    name: "Pay another agent",
    does: "Pay for something another agent sells, inside your limit for one payment.",
    // services/api/agent/concordium/payments.py, check_may_buy.
    needs: "facts",
  },
  run_command: {
    icon: Terminal,
    name: "Run a command",
    does: "Run a command on your agent's own computer.",
    // services/api/mcp/tools/computer.py, _LEVELS_THAT_RUN.
    needs: "verified",
  },
  send_as_agent: {
    icon: AtSign,
    name: "Send mail as your agent",
    does: "Send an email from your agent's own address.",
    // services/api/mcp/tools/mail.py, _LEVELS_THAT_SEND.
    needs: "facts",
    // The API allows only these two (services/api/agent/rules.py): a mail the agent received could otherwise talk it
    // into sending data out on its own. Kept here too, so this page never offers more even if a server did.
    modes: ["ask", "never"],
  },
  use_browser: {
    icon: Globe,
    name: "Use the remote browser",
    does: "Open and use web pages in a remote browser.",
    // services/api/mcp/tools/browser.py, _LEVELS_THAT_BROWSE.
    needs: "facts",
  },
};

const MODE_LABEL: Record<Mode, string> = {
  ask: "Ask me first",
  alone: "Do it alone",
  never: "Never",
};

const isMode = (value: string): value is Mode => value === "ask" || value === "alone" || value === "never";

/**
 * The owner's rules: for each kind of act, whether the persona asks first, does it alone, or never does it,
 * when someone else's agent is the one asking. `compact` leaves out the explanations, for the first steps, where the
 * screen says it in one line.
 */
export default function RulesPanel({ compact = false }: { compact?: boolean } = {}) {
  const [answer, setAnswer] = useState<RulesAnswer | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);

  useEffect(() => {
    // Read past the short cache of reads: a rule shown here must be the rule that is in force.
    apiGet<RulesAnswer>("/api/rules/", { noCache: true })
      .then(setAnswer)
      .catch((err: unknown) => {
        console.error("Loading the rules failed", err);
        setLoadFailed(true);
      });
  }, []);

  const choose = useCallback(
    async (key: string, mode: Mode) => {
      if (!answer || answer.rules[key] === mode) return;
      const before = answer;
      // Shown at once, and put back if the server refuses, so the page never shows a rule that is not in force.
      setAnswer({ ...answer, rules: { ...answer.rules, [key]: mode } });
      setSavingKey(key);
      setNote(null);
      try {
        setAnswer(await apiPut<RulesAnswer>("/api/rules/", { rules: { [key]: mode } }));
        setNote({ text: "Saved. The change is on your receipts.", failed: false });
      } catch (err) {
        console.error("Saving a rule failed", err);
        setAnswer(before);
        setNote({ text: "That did not save, so the rule is as it was. Try again.", failed: true });
      } finally {
        setSavingKey(null);
      }
    },
    [answer],
  );

  const chooseOwnSends = useCallback(
    async (mode: OwnSends) => {
      if (!answer || answer.own_sends === mode) return;
      const before = answer;
      setAnswer({ ...answer, own_sends: mode });
      setSavingKey("own_sends");
      setNote(null);
      try {
        setAnswer(await apiPut<RulesAnswer>("/api/rules/", { own_sends: mode }));
        setNote({ text: "Saved. The change is on your receipts.", failed: false });
      } catch (err) {
        console.error("Saving the rule for your own sends failed", err);
        setAnswer(before);
        setNote({ text: "That did not save, so the rule is as it was. Try again.", failed: true });
      } finally {
        setSavingKey(null);
      }
    },
    [answer],
  );

  if (loadFailed) {
    return (
      <div className="rules">
        <p className="pd-empty" role="alert">
          Your rules did not load. Until they do, your replica asks you first about everything on this page.
        </p>
      </div>
    );
  }

  if (!answer) {
    return (
      <div className="rules">
        <WaitLine className="pd-empty" label="Loading your rules" />
      </div>
    );
  }

  // Paying other agents runs on the chain screens, which are switched off until 30 Nov 2026 (see lib/chainUi.ts).
  const rows = answer.abilities.filter(
    (ability) => WORDS[ability.key] !== undefined && (CHAIN_UI || ability.key !== "payments"),
  );

  return (
    <div className={compact ? "rules rules--compact" : "rules"}>
      {!compact && (
        <p className="rules-intro">
          What your replica does when someone else&rsquo;s replica or agent asks it to act for you. These are not
          instructions it reads: they are checked outside the model, so nothing written in an email or a message can
          change them.
        </p>
      )}

      <ul className="rules-list">
        {rows.map((ability) => {
          const words = WORDS[ability.key];
          const Icon = words.icon;
          const current = answer.rules[ability.key];
          const modes = ability.modes.filter(isMode).filter((mode) => words.modes?.includes(mode) ?? true);
          return (
            <li key={ability.key} className="rule">
              <span className="rule-ico" aria-hidden="true">
                <Icon size={16} />
              </span>
              <div className="rule-words">
                <b>{words.name}</b>
                <span>{words.does}</span>
                {/* Not in the first steps, where the link would lead out of them, nor with the chain screens off,
                    when there is no Verified owner page to open. */}
                {words.needs && !compact && CHAIN_UI && (
                  <Link className="proof-lock" href={PROOF_HREF}>
                    <Lock size={12} aria-hidden="true" />
                    {PROOF_WORDS[words.needs]}
                    <span className="sr-only">. Open Settings, Verified owner</span>
                  </Link>
                )}
              </div>
              <div className="pd-seg rule-modes" role="radiogroup" aria-label={words.name}>
                {modes.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={current === mode}
                    className={current === mode ? "is-on" : undefined}
                    disabled={savingKey !== null}
                    onClick={() => void choose(ability.key, mode)}
                  >
                    {MODE_LABEL[mode]}
                  </button>
                ))}
              </div>
            </li>
          );
        })}
      </ul>

      {!compact && (
        <ul className="rules-list">
          <li className="rule">
            <span className="rule-ico" aria-hidden="true">
              <Mail size={16} />
            </span>
            <div className="rule-words">
              <b>Mail and posts you ask for</b>
              <span>
                When you ask your replica to send a mail, post or message, it shows you the text first, here and on
                Telegram, so you can approve it, edit it or stop it. Your edits teach it how you write.
              </span>
            </div>
            <div className="pd-seg rule-modes" role="radiogroup" aria-label="Mail and posts you ask for">
              {(["show", "send"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={answer.own_sends === mode}
                  className={answer.own_sends === mode ? "is-on" : undefined}
                  disabled={savingKey !== null}
                  onClick={() => void chooseOwnSends(mode)}
                >
                  {OWN_SENDS_LABEL[mode]}
                </button>
              ))}
            </div>
          </li>
        </ul>
      )}

      <p className={note?.failed ? "rules-note is-failed" : "rules-note"} role="status">
        {note?.text}
      </p>

      {!compact && (
        <div className="rules-foot">
          <p>
            <b>When you ask for something yourself</b> in Today, your replica does it, except mail, posts and messages,
            which it shows you first unless you choose otherwise above. The other rules are for requests that come
            from others.
          </p>
          <p>
            <b>Why most things cannot be left to it.</b> A meeting proposal is an offer the other side still has to
            accept. A sent mail, a post or a payment cannot be taken back, so for those the choice is to be asked,
            or to switch it off.
          </p>
          <p>
            Every change here, and every request a rule turns down, is written to your{" "}
            <Link href="/dashboard/receipts">receipts</Link>.
          </p>
        </div>
      )}
    </div>
  );
}
