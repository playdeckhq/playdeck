"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Check, Lock } from "lucide-react";
import RightRail from "@/components/RightRail";
import { useDashboard } from "@/contexts/DashboardContext";
import { useDashboardActivity } from "@/contexts/DashboardActivityContext";
import { APP_NAMES, useConnectedApps } from "@/lib/connected-apps";
import { getReceipts, wordsFor, type Receipt, type ReceiptGroup } from "@/lib/receipts";
import { getVaultStatus, type VaultStatus } from "@/lib/vault";

const PILL: Record<ReceiptGroup, { tone: string; text: string }> = {
  you: { tone: "plain", text: "You" },
  rule: { tone: "plain", text: "Rule" },
  refused: { tone: "stop", text: "Turned away" },
};

const clock = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;

/**
 * The right side of Today, laid out like the app preview on the website: what waits for the owner, the calls to
 * other agents, the apps in reach, the latest records, and the vault's state at the foot. Every line is read from
 * the API. A part with nothing to show says so in one line, or is left out when an empty line would add nothing.
 */
export default function TodayPanel() {
  const { user } = useDashboard();
  const { activity, counts } = useDashboardActivity();
  const apps = useConnectedApps(user?.id);
  const [receipts, setReceipts] = useState<Receipt[] | null>(null);
  const [vault, setVault] = useState<VaultStatus | null>(null);

  useEffect(() => {
    if (!user?.id) return;
    let cancelled = false;
    getReceipts(user.id)
      .then((answer) => {
        if (!cancelled) setReceipts(answer.available ? answer.receipts.slice(0, 3) : []);
      })
      .catch((err: unknown) => {
        console.warn("Today: the receipts did not load", err);
        if (!cancelled) setReceipts([]);
      });
    void getVaultStatus().then((status) => {
      if (!cancelled) setVault(status);
    });
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  const waiting = [
    ...activity.approvals.map((a) => ({ id: `a-${a.id}`, text: a.summary || "Something to approve" })),
    ...activity.meetingsAwaitingMe.map((m) => ({ id: `m-${m.id}`, text: m.payload.title || "A meeting to answer" })),
  ].slice(0, 3);

  return (
    <aside className="app-rail today-panel" aria-label="Your day">
      <h4>
        Needs you{counts.inboxAction > 0 && <span>{counts.inboxAction}</span>}
      </h4>
      {waiting.length === 0 ? (
        <p className="tp-quiet">
          <Check size={14} aria-hidden="true" />
          Nothing needs you.
        </p>
      ) : (
        <ul className="tp-rows">
          {waiting.map((w) => (
            <li key={w.id}>
              <Link href="/dashboard/inbox">
                <span className="tp-row-text">{w.text}</span>
                <span className="tp-pill tp-pill--wait">Needs you</span>
              </Link>
            </li>
          ))}
        </ul>
      )}

      <RightRail />

      <h4>
        In reach
        <Link className="tp-more" href="/dashboard/vault">
          {apps && apps.length > 0 ? "Manage" : "Connect"}
        </Link>
      </h4>
      {apps === null ? null : apps.length === 0 ? (
        <p className="tp-quiet tp-quiet--plain">No apps yet. Connect your calendar so it can offer real times.</p>
      ) : (
        <ul className="tp-tiles">
          {apps.map((app) => (
            <li key={app} title={APP_NAMES[app] ?? app}>
              <img src={`/apps/${app}.svg`} alt={APP_NAMES[app] ?? app} width={22} height={22} />
            </li>
          ))}
        </ul>
      )}

      {receipts !== null && receipts.length > 0 && (
        <>
          <h4>
            Latest receipts
            <Link className="tp-more" href="/dashboard/receipts">
              All
            </Link>
          </h4>
          <ul className="tp-rows">
            {receipts.map((r) => {
              const words = wordsFor(r, { brief: true });
              const pill = PILL[words.group];
              return (
                <li key={r.hash}>
                  <span className="tp-row-text">
                    {words.what}
                    <small title={words.why}>{words.why}</small>
                  </span>
                  <span className={`tp-pill tp-pill--${pill.tone}`}>{pill.text}</span>
                </li>
              );
            })}
          </ul>
        </>
      )}

      {/* A stopped vault is its normal state between demos; a warning beside every page told new people something
          was broken. The Vault page still says it, for anyone who looks. */}
      {vault?.configured && vault.reachable && (
        <Link href="/dashboard/vault" className={`tp-vault ${vault.trusted ? "" : "is-stopped"}`}>
          <Lock size={15} aria-hidden="true" />
          <span>
            <b>{vault.trusted ? "Vault running" : vault.reachable ? "Vault check failed" : "Vault not running"}</b>
            <small>
              {vault.trusted
                ? `Checked at ${clock(vault.checked_at) ?? "start"}. The code is the published one.`
                : vault.reachable
                  ? "It is running but did not pass its check just now, so nothing is claimed for it."
                  : "It is not running right now. Your app keys are not in it yet."}
            </small>
          </span>
        </Link>
      )}
    </aside>
  );
}
