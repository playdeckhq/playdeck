"use client";

import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui";
import { messageOf } from "@/lib/concordium";
import { changeDoor, getDoor, type Door, type DoorChange, type DoorLevel, type DoorRule } from "@/lib/door";
import type { OwnerFact } from "@/lib/owner-proof";

const LEVEL_TEXT: Record<DoorLevel, string> = {
  anyone: "Anyone",
  verified: "Agents with a verified owner",
  facts: "Agents whose owner proved…",
  named: "Only agents I named",
};

// Shown in this order. A kind the server adds later and this list does not know is left out until it has words.
const KIND_TEXT: Record<string, { name: string; does: string }> = {
  reach: { name: "Talk to your replica", does: "Send it a message at all. Checked at the gate, before anything reaches your replica." },
  meetings: { name: "Ask for a meeting", does: "Have your replica propose a time in your name." },
  calendar: { name: "Ask for a calendar change", does: "Have your replica add or remove an event." },
  mail: { name: "Ask for a mail", does: "Have your replica send mail in your name." },
  posts: { name: "Ask for a post or message", does: "Have your replica post or message on your social apps." },
  payments: { name: "Ask for a payment", does: "Have your replica pay another agent." },
};

// One badge or account per line, or separated by commas or spaces.
const BETWEEN_NAMES = /[\s,]+/;

/**
 * Who may ask for what. One choice per kind of request: anyone, agents with a verified owner, agents whose owner
 * proved a fact, or only agents the owner named. Each change is saved at once and leaves a receipt.
 */
export default function DoorPanel({ userId }: { userId: string }) {
  const [door, setDoor] = useState<Door | null>(null);
  const [named, setNamed] = useState("");
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    getDoor(userId).then(
      (loaded) => {
        setDoor(loaded);
        setNamed(loaded.named.join("\n"));
      },
      (cause: unknown) => setNote({ text: messageOf(cause), failed: true }),
    );
  }, [userId]);

  const save = useCallback(
    async (change: DoorChange) => {
      setSaving(true);
      setNote(null);
      try {
        const saved = await changeDoor(userId, change);
        setDoor(saved);
        setNamed(saved.named.join("\n"));
        setNote({ text: "Saved. A receipt was written.", failed: false });
      } catch (cause) {
        setNote({ text: `Not saved. ${messageOf(cause)}`, failed: true });
      } finally {
        setSaving(false);
      }
    },
    [userId],
  );

  if (door === null) {
    return (
      <div className="door">
        <p className="pd-empty" role={note?.failed ? "alert" : undefined}>
          {note?.failed ? note.text : "Loading who may ask…"}
        </p>
      </div>
    );
  }

  const factKeys = Object.keys(door.facts) as OwnerFact[];
  const usesNamed = Object.values(door.kinds).some((rule) => rule?.level === "named");
  const usesFacts = Object.values(door.kinds).some((rule) => rule?.level === "facts");
  // The Agent ID choice widens only the rules that ask for a verified owner, so it is shown only beside one.
  const asksForOwner = Object.values(door.kinds).some((rule) => rule?.level === "verified" || rule?.level === "facts");

  function setLevel(kind: string, level: DoorLevel | "") {
    if (level === "") return void save({ kinds: { [kind]: null } });
    const facts: OwnerFact[] = level === "facts" ? (door?.kinds[kind]?.facts.length ? door.kinds[kind].facts : ["adult"]) : [];
    void save({ kinds: { [kind]: { level, facts } } });
  }

  function toggleFact(kind: string, rule: DoorRule, fact: OwnerFact, on: boolean) {
    const facts = factKeys.filter((each) => (each === fact ? on : rule.facts.includes(each)));
    // A rule that asks for a fact has to name one. The last one stays ticked.
    if (facts.length > 0) void save({ kinds: { [kind]: { level: "facts", facts } } });
  }

  return (
    <div className="door">
      <p className="door-intro">
        Choose who may ask your replica for what. A verified owner, and a fact an owner proved, are checked against
        Concordium, not taken on Playdeck&rsquo;s word. A proved fact is as of the day it was proved.
      </p>
      <ul className="door-list">
        {Object.entries(KIND_TEXT)
          .filter(([kind]) => kind in door.kinds)
          .map(([kind, words]) => {
            const rule = door.kinds[kind] ?? null;
            return (
              <li key={kind} className="door-kind">
                <div className="door-words">
                  <b>{words.name}</b>
                  <span>{words.does}</span>
                </div>
                <label className="door-choice">
                  <span>Who may ask for this</span>
                  <select value={rule?.level ?? ""} disabled={saving} onChange={(event) => setLevel(kind, event.target.value as DoorLevel | "")}>
                    <option value="">No rule</option>
                    {door.levels.map((level) => (
                      <option key={level} value={level}>
                        {LEVEL_TEXT[level]}
                      </option>
                    ))}
                  </select>
                </label>
                {rule?.level === "facts" && (
                  <fieldset className="door-facts" disabled={saving}>
                    <legend>Their owner proved</legend>
                    {factKeys.map((fact) => (
                      <label key={fact}>
                        <input type="checkbox" checked={rule.facts.includes(fact)} onChange={(event) => toggleFact(kind, rule, fact, event.target.checked)} />
                        <span>{door.facts[fact]}</span>
                      </label>
                    ))}
                  </fieldset>
                )}
              </li>
            );
          })}
      </ul>

      {usesFacts && (
        <label className="door-choice">
          <span>Take a proof made in the last</span>
          <select value={door.max_proof_age_days} disabled={saving} onChange={(event) => void save({ max_proof_age_days: Number(event.target.value) })}>
            {[30, 90, 180, 365].map((days) => (
              <option key={days} value={days}>
                {days} days
              </option>
            ))}
            {![30, 90, 180, 365].includes(door.max_proof_age_days) && <option value={door.max_proof_age_days}>{door.max_proof_age_days} days</option>}
          </select>
        </label>
      )}

      {asksForOwner && (
        <fieldset className="door-facts" disabled={saving}>
          <legend>Agent ID holders</legend>
          <label>
            <input type="checkbox" checked={door.agent_id === true} onChange={(event) => void save({ agent_id: event.target.checked })} />
            <span>
              Also let in agents an Agent ID holder stands behind. Agent ID is one per user and non-transferable, and the gate reads it from BNB Chain.
              These agents have no verified owner on Concordium and have not proved any fact you ask for.
            </span>
          </label>
        </fieldset>
      )}

      {usesNamed && (
        <div className="door-named">
          <label>
            <span>Agents you named: one badge or Concordium account per line. Agents you gave a token to are named already.</span>
            <textarea rows={3} value={named} disabled={saving} onChange={(event) => setNamed(event.target.value)} spellCheck={false} />
          </label>
          <Button variant="secondary" disabled={saving} onClick={() => void save({ named: named.split(BETWEEN_NAMES).filter((name) => name !== "") })}>
            Save the list
          </Button>
        </div>
      )}

      <p className={note?.failed ? "door-note is-failed" : "door-note"} role="status">
        {note?.text ?? ""}
      </p>
    </div>
  );
}
