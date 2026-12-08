"use client";

import Link from "next/link";
import {
  ArrowRight,
  Check,
  ChevronRight,
  CreditCard,
  KeyRound,
  MessageCircle,
  ShieldAlert,
  Zap,
  type IconComponent,
} from "@/components/ui/icons";
import { hasAppLogo } from "@/lib/app-logos";
import { wordsFor, type Receipt } from "@/lib/receipts";
import { whenOf } from "@/lib/when";
import { useToday } from "./TodayContext";

const SHOWN = 4;

/** The mark a record is listed with: turned away, paid, an app given or taken, a decision, or something done. */
function markOf(receipt: Receipt): IconComponent {
  if (receipt.kind === "call") return receipt.allowed ? MessageCircle : ShieldAlert;
  if (receipt.outcome === "refused") return ShieldAlert;
  if (receipt.payment) return CreditCard;
  if (receipt.kind === "permission") return KeyRound;
  if (receipt.kind === "decision") return Check;
  return Zap;
}

/** The latest records, newest first, as a panel of the right column. Left out while there are none. */
export default function TodayActivity() {
  const latest = useToday()?.receipts?.slice(0, SHOWN) ?? [];
  if (latest.length === 0) return null;

  return (
    <section className="today-card today-activity" aria-labelledby="today-activity-title">
      <header>
        <h4 id="today-activity-title">Recent activity</h4>
        <Link href="/dashboard/receipts">
          All receipts
          <ArrowRight size={14} aria-hidden="true" />
        </Link>
      </header>
      <ul>
        {latest.map((receipt) => {
          const words = wordsFor(receipt, { brief: true });
          const Mark = markOf(receipt);
          // An app's own logo says more than a general mark, and brings the row its colour.
          const app = receipt.kind !== "call" && hasAppLogo(receipt.app) ? receipt.app : null;
          return (
            <li key={receipt.hash}>
              <Link href="/dashboard/receipts" title={`${words.what}. ${words.why}`}>
                {app ? (
                  <img src={`/apps/${app}.svg`} alt="" width={18} height={18} />
                ) : (
                  <Mark size={18} aria-hidden="true" />
                )}
                <time dateTime={receipt.at}>{whenOf(receipt.at)}</time>
                <span>{words.what}</span>
                <ChevronRight size={16} aria-hidden="true" />
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
