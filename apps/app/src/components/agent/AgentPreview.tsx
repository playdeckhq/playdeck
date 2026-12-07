import Link from "next/link";
import {
  AppWindow,
  CalendarClock,
  Globe,
  Lightbulb,
  Lock,
  Mail,
  MessagesSquare,
  Play,
  Send,
  Terminal,
  WalletCards,
  type IconComponent,
} from "@/components/ui/icons";

import type { AgentLevel } from "@/lib/agent-console";
import { FIRST_AGENT_RECORDING } from "@/lib/agent-desktop-recording";

/** The tabs of the agent's console that stand for a part of it. */
export type AgentTab = "computer" | "mail" | "schedules" | "browser" | "channels";

type PartId = "page" | "mail-in" | "computer" | "schedules" | "channels" | "memory" | "mail-out" | "web" | "wallet";

interface Part {
  id: PartId;
  name: string;
  line: string;
  icon: IconComponent;
}

// Which level opens which part is decided in one place in the API (services/api/agent/power.py). These two lists
// follow it, and name the same nine parts as the public site does.
const FOR_A_VERIFIED_OWNER: readonly Part[] = [
  {
    id: "page",
    name: "Name and page",
    line: "A public page at yourname.playdeck.co that shows who stands behind it.",
    icon: Globe,
  },
  {
    id: "mail-in",
    name: "Mail in",
    line: "Its own address. Mail from senders you listed reaches it. The rest waits for you.",
    icon: Mail,
  },
  {
    id: "computer",
    name: "Computer",
    line: "A Linux machine of its own. It holds none of your keys and sleeps when idle.",
    icon: Terminal,
  },
  {
    id: "schedules",
    name: "Schedules",
    line: "Tasks that run on time, also while the computer sleeps.",
    icon: CalendarClock,
  },
  {
    id: "channels",
    name: "Channels",
    line: "A Telegram bot of its own, a command on Discord and mentions on Slack.",
    icon: MessagesSquare,
  },
  {
    id: "memory",
    name: "Memory",
    line: "What it learned. You can read, correct and delete every line.",
    icon: Lightbulb,
  },
];

const FOR_A_PROVED_FACT: readonly Part[] = [
  { id: "mail-out", name: "Mail out", line: "Only mail you approved, one at a time.", icon: Send },
  {
    id: "web",
    name: "Open web and browser",
    line: "Web pages in its own browser. You take over to sign in.",
    icon: AppWindow,
  },
  {
    id: "wallet",
    name: "Wallet and budget",
    line: "Its own Concordium account, with a limit you set.",
    icon: WalletCards,
  },
];

const TAB_PARTS: Record<AgentTab, readonly PartId[]> = {
  computer: ["computer"],
  mail: ["mail-in", "mail-out"],
  schedules: ["schedules"],
  browser: ["web"],
  channels: ["channels"],
};

const NO_PARTS: readonly PartId[] = [];

interface AgentPreviewProps {
  /**
   * The owner's level as the API reads it now. It marks the needs already met and picks the next step: proving, or
   * naming the agent. A page says a switched-off agent in its own words before it gets here.
   */
  level: AgentLevel;
  /** The tab this stands on, whose part is lit. Left out on the overview, where no part is. */
  tab?: AgentTab;
}

/**
 * What an agent gets, shown while the owner has none: the nine parts under the proof each one needs, and the one
 * step that comes next. Every page of the agent's console shows this in place of an empty page.
 */
export function AgentPreview({ level, tab }: AgentPreviewProps) {
  const ownerProved = level === "verified" || level === "facts";
  const lit = tab ? TAB_PARTS[tab] : NO_PARTS;
  const groups = (
    <div className="agp-groups">
      <PartGroup title="Needs a verified owner" proved={ownerProved} parts={FOR_A_VERIFIED_OWNER} lit={lit} wide />
      <PartGroup
        title="Also needs a proved fact, such as being an adult"
        proved={level === "facts"}
        parts={FOR_A_PROVED_FACT}
        lit={lit}
      />
    </div>
  );
  const next = (
    <div className="agp-next">
      {ownerProved ? (
        <>
          <Link className="pd-btn pd-btn--primary" href="/dashboard/agent">
            Choose a name
          </Link>
          <p>Your agent starts once it has a name.</p>
        </>
      ) : (
        <>
          <Link className="pd-btn pd-btn--primary" href="/dashboard/settings/identity">
            Prove you own it
          </Link>
          <p>Three approvals in your Concordium wallet, about five minutes.</p>
        </>
      )}
    </div>
  );

  // The overview has the room to say what an agent is before listing its parts. A tab keeps to the short form:
  // its own heading already says what the part is.
  if (tab === undefined) {
    return (
      <section className="agp agp--first" data-tone="pink" aria-label="What your agent gets">
        <div className="agp-hero">
          <h2>An agent with a computer of its own</h2>
          <p>You have no agent yet. This is what it gets, and what each part needs from you.</p>
          {next}
          {/* The Desktop tab plays the recording only when the build carries one. */}
          {FIRST_AGENT_RECORDING !== null && (
            <Link className="agp-watch" href="/dashboard/agent/desktop">
              <Play size={11} fill="currentColor" aria-hidden="true" />
              Watch a recording of the first agent at work
            </Link>
          )}
        </div>
        {groups}
      </section>
    );
  }

  return (
    <section className="agp" aria-label="What your agent gets">
      <p className="agp-lead">You have no agent yet. This is what it gets, and what each part needs from you.</p>
      {groups}
      {next}
    </section>
  );
}

interface PartGroupProps {
  title: string;
  proved: boolean;
  parts: readonly Part[];
  lit: readonly PartId[];
  /** Twice the width of the other group, so its parts sit two abreast. */
  wide?: boolean;
}

function PartGroup({ title, proved, parts, lit, wide = false }: PartGroupProps) {
  return (
    <div className={wide ? "agp-group agp-group--wide" : "agp-group"}>
      <div className="agp-group-head">
        {!proved && <Lock size={12} aria-hidden="true" />}
        <h2 className="you-h">{title}</h2>
        {proved && <span className="pd-pill pd-pill--ok">Proved</span>}
      </div>
      <ul className="agp-parts">
        {parts.map(({ id, name, line, icon: Icon }) => (
          <li key={id} className="agp-part" aria-current={lit.includes(id) ? "true" : undefined}>
            <Icon size={14} aria-hidden="true" />
            <b>{name}</b>
            <span>{line}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
