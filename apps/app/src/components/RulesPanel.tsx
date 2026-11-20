"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CalendarClock, CalendarPlus, Coins, Mail, Megaphone, type LucideIcon } from "lucide-react";

import { apiGet, apiPut } from "@/lib/api";

type Mode = "ask" | "alone" | "never";

interface RulesAnswer {
  rules: Record<string, string>;
  abilities: { key: string; modes: string[] }[];
}

interface AbilityWords {
  icon: LucideIcon;
  name: string;
  does: string;
}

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

  if (loadFailed) {
    return (
      <div className="rules">
        <p className="pd-empty" role="alert">
          Your rules did not load. Until they do, your persona asks you first about everything on this page.
        </p>
      </div>
    );
  }

  if (!answer) {
    return (
      <div className="rules">
        <p className="pd-empty">Loading your rules…</p>
      </div>
    );
  }

  const rows = answer.abilities.filter((ability) => WORDS[ability.key] !== undefined);

  return (
    <div className={compact ? "rules rules--compact" : "rules"}>
      {!compact && (
        <p className="rules-intro">
          What your persona does when someone else&rsquo;s persona or agent asks it to act for you. These are not
          instructions it reads: they are checked outside the model, so nothing written in an email or a message can
          change them.
        </p>
      )}

      <ul className="rules-list">
        {rows.map((ability) => {
          const words = WORDS[ability.key];
          const Icon = words.icon;
          const current = answer.rules[ability.key];
          return (
            <li key={ability.key} className="rule">
              <span className="rule-ico" aria-hidden="true">
                <Icon size={16} />
              </span>
              <div className="rule-words">
                <b>{words.name}</b>
                <span>{words.does}</span>
              </div>
              <div className="pd-seg rule-modes" role="radiogroup" aria-label={words.name}>
                {ability.modes.filter(isMode).map((mode) => (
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

      <p className={note?.failed ? "rules-note is-failed" : "rules-note"} role="status">
        {note?.text}
      </p>

      {!compact && (
        <div className="rules-foot">
          <p>
            <b>When you ask for something yourself</b> in Today, your persona does it. These rules are for requests
            that come from others.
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
