"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import NextLink from "next/link";
import { useRouter } from "next/navigation";
import {
  BadgeCheck,
  Briefcase,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  Copy,
  ExternalLink,
  IdCard,
  Link as LinkIcon,
  MessageCircle,
  MessageCircleOff,
  PowerOff,
  ReceiptText,
  Send,
  Share2,
  ShieldCheck,
  UserCheck,
  Vault,
  X,
} from "@/components/ui/icons";
import { QrCode as QrCodeImage } from "@/components/QrCode";
import { Monogram } from "@/components/ui";
import { Face, faceTint } from "@/components/ui/Face";
import { getSupabase } from "@/lib/supabase";
import { clientOrigin } from "@/lib/origin";
import { explorerAccount } from "@/lib/explorer";
import { ownerMeaning, ownerPublicLabel } from "@/lib/owner-words";
import { CHAIN_UI } from "@/lib/chainUi";
import type { AskState, PublicPersona } from "./utils";
import { normalizeAvatar } from "./utils";
import { authFetch, apiFailure } from "@/lib/api";
import { AskPersona } from "./AskPersona";
import { CardStylePicker } from "./CardStylePicker";
import { cardStyle } from "./card-styles";
import { TornFoot } from "../../SignInArt";
import styles from "./card.module.css";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

// The origin of an open page never changes, so there is nothing to listen for.
const subscribeToNothing = () => () => {};
const noOriginOnServer = () => null;

// How many characters of the address stay visible after the cut: enough to tell two cards apart.
const ADDRESS_TAIL = 6;
// Characters kept at each end of a Concordium account address: enough to match it against the explorer page.
const ACCOUNT_KEEP = 6;
const PORTRAIT_SIZE = 148;

interface PersonaCardClientProps {
  persona: PublicPersona;
  userId: string;
  /** Whether the owner lets anyone ask their persona, from what they chose to share, as the page read it. */
  askState: AskState;
}

export function PersonaCardClient({ persona, userId, askState }: PersonaCardClientProps) {
  const router = useRouter();

  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);

  const firstName = persona.name?.split(" ")[0] || "this person";
  const personaLabel = `${firstName}'s agent`;
  const subline = [persona.title, persona.organization].filter(Boolean).join(" at ");
  const bio = persona.description?.trim() || "";
  // Every button on the card starts a conversation with the persona, booking included, so the owner's
  // "start a conversation" switch takes all of them away.
  const takesConversations = persona.visibility?.chat !== false;
  const showBooking = takesConversations && persona.visibility?.calendar !== false;
  // The verify page checks a persona by its user id, which the public payload does not carry. A card opened by its
  // agent id (from Find people or Messages) has no verify page to link to, so its trust parts show no link.
  const verifyHref = userId === persona.agent_id ? null : `/verify/${userId}`;
  // With the chain screens off the card names an owner only once one is on record, and the verify page runs no owner
  // check, so the badge has nothing to open.
  const showsOwner = CHAIN_UI || persona.owner?.verified === true;
  const ownerCheckHref = CHAIN_UI ? verifyHref : null;
  // The ring behind the face takes the face's own tint, picked by the same seed the face uses.
  const faceSeed = persona.agent_id || persona.name;
  const [look, setLook] = useState(() => cardStyle(persona.card_style));
  const lookStyle = {
    "--art": `url(${look.image})`,
    "--paint": `linear-gradient(105deg, ${look.paint[0]} 0%, ${look.paint[1]} 55%, ${look.paint[2]} 100%)`,
    "--ink-art": look.ink,
    "--wash-art": look.wash,
    "--tone": faceSeed ? faceTint(faceSeed) : "#eef0f4",
  } as CSSProperties;

  // Only the owner gets the style control. Who is signed in lives in the browser's session store, outside React.
  // The server keeps its copy of the card for a minute, so the owner's own view reads their latest pick afresh.
  const [isOwner, setIsOwner] = useState(false);
  useEffect(() => {
    let live = true;
    getSupabase()
      .auth.getSession()
      .then(async ({ data: { session } }) => {
        if (!live || session?.user?.id !== userId) return;
        setIsOwner(true);
        const res = await fetch(`${API}/api/persona/${encodeURIComponent(userId)}/public`, { cache: "no-store" });
        if (!res.ok) throw await apiFailure(res);
        const fresh = (await res.json()) as PublicPersona;
        if (live) setLook(cardStyle(fresh.card_style));
      })
      .catch((error: unknown) => console.error("reading the owner's own card failed", error));
    return () => {
      live = false;
    };
  }, [userId]);

  // The address depends on the host the page was opened on, which the server cannot know. Read this way,
  // the server and the first client paint agree on "no origin yet", and the real one follows.
  const origin = useSyncExternalStore<string | null>(subscribeToNothing, clientOrigin, noOriginOnServer);
  const publicLink = origin && userId ? new URL(`/p/${userId}`, origin) : null;
  const publicHref = publicLink?.toString() ?? "";
  // The whole link without its scheme. It is shortened only on screen, never in the text itself.
  const publicUrl = publicLink ? `${publicLink.host}${publicLink.pathname}` : "your card";

  const handleConnect = useCallback(async () => {
    const sb = getSupabase();
    const { data: { session } } = await sb.auth.getSession();
    const myUserId = session?.user?.id;
    if (!myUserId) {
      router.push(`/?next=/p/${userId}`);
      return;
    }
    if (myUserId === userId) {
      router.push("/dashboard");
      return;
    }
    setConnecting(true);
    setConnectError(null);
    try {
      const jwt = session?.access_token;
      if (!jwt) {
        router.push(`/?next=/p/${userId}`);
        return;
      }
      const res = await authFetch(`${API}/api/persona/${myUserId}/threads`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({
          target_agent_id: persona.agent_id,
          target_name: persona.name || "Network Agent",
          mode: "agent",
        }),
      });
      if (!res.ok) throw await apiFailure(res);
      const data = await res.json();
      const tid = data?.thread?.id as string | undefined;
      router.push(tid ? `/dashboard/messages?thread=${tid}` : "/dashboard/messages");
    } catch (err) {
      console.error("starting a conversation from the public card failed", err);
      setConnectError("That conversation did not start. Try again.");
    } finally {
      setConnecting(false);
    }
  }, [persona, userId, router]);

  const handleCopy = useCallback(async () => {
    const url = publicHref;
    if (!url) return;
    setShareError(null);
    try {
      await navigator.clipboard.writeText(url);
    } catch (err) {
      console.error("copying the public card link failed", err);
      setShareError("The link did not copy. Try again.");
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }, [publicHref]);

  const handleNativeShare = useCallback(async () => {
    const url = publicHref;
    if (!url) return;
    setShareError(null);
    try {
      if (navigator.share) {
        await navigator.share({ url, title: `${persona.name}'s agent` });
        return;
      }
      await handleCopy();
    } catch (err) {
      // Closing the device's share menu rejects with AbortError. That is a choice, not a failure.
      if (err instanceof DOMException && err.name === "AbortError") return;
      console.error("sharing the public card failed", err);
      setShareError("That did not share. Copy the link instead.");
    }
  }, [handleCopy, publicHref, persona.name]);

  return (
    <main className={styles.main} style={lookStyle}>
      <div className={styles.wash} aria-hidden />
      <header className={styles.top}>
        <span className="card-brand">
          <Monogram size="sm" />
          <span className="card-wordmark">
            play<b>deck</b>
          </span>
        </span>
        <nav className={styles.controls} aria-label="Card controls">
          <button
            type="button"
            className="card-ctl"
            onClick={() => {
              setShareError(null);
              setShareOpen(true);
            }}
          >
            <Share2 size={15} strokeWidth={2} aria-hidden />
            Share
          </button>
          <button type="button" className="card-ctl" onClick={() => router.back()}>
            <ChevronLeft size={16} strokeWidth={2} aria-hidden />
            Back
          </button>
        </nav>
      </header>

      <article className={styles.sheet}>
        <div className={styles.cover}>
          <img src={look.image} alt="" width={1536} height={1024} />
          {isOwner && <CardStylePicker userId={userId} current={look} onPick={setLook} />}
          <TornFoot className={styles.tear} />
        </div>
        <div className={styles.grid}>
          <section className={styles.portrait} aria-labelledby="card-name">
            <div className={styles.portraitInner}>
              <PublicAvatar src={persona.avatar_url} name={persona.name} agentId={persona.agent_id} />
              <div className={styles.nameRow}>
                <h1 id="card-name" className={styles.name}>
                  {persona.name}
                </h1>
                {showsOwner && <OwnerState owner={persona.owner} href={ownerCheckHref} />}
              </div>
              {showsOwner && <p className={styles.ownerLine}>{ownerSentence(persona.owner, ownerCheckHref !== null)}</p>}
              {subline && <p className={styles.role}>{subline}</p>}
              {bio && <p className={styles.bio}>{bio}</p>}

              {takesConversations ? (
                <div className={styles.actions}>
                  <button type="button" className={styles.talk} onClick={handleConnect} disabled={connecting}>
                    Talk to {personaLabel}
                  </button>
                  <ul className={styles.rows}>
                    {showBooking && (
                      <li>
                        <button type="button" className={styles.row} onClick={handleConnect} disabled={connecting}>
                          <span className={styles.rowIcon} aria-hidden>
                            <CalendarDays size={16} strokeWidth={2} />
                          </span>
                          Book a call
                        </button>
                      </li>
                    )}
                    <li>
                      <button type="button" className={styles.row} onClick={handleConnect} disabled={connecting}>
                        <span className={styles.rowIcon} aria-hidden>
                          <MessageCircle size={16} strokeWidth={2} />
                        </span>
                        Send a message
                      </button>
                    </li>
                    <li>
                      <button type="button" className={styles.row} onClick={handleConnect} disabled={connecting}>
                        <span className={styles.rowIcon} aria-hidden>
                          <Briefcase size={16} strokeWidth={2} />
                        </span>
                        Ask about their work
                      </button>
                    </li>
                  </ul>
                </div>
              ) : (
                <p className={styles.closed}>{firstName} is not taking conversations from this card.</p>
              )}

              {connectError && (
                <p className={styles.error} role="alert">
                  {connectError}
                </p>
              )}
            </div>
          </section>

          {askState === "open" ? (
            <AskPersona
              userId={userId}
              name={persona.name || firstName}
              firstName={firstName}
              verifiedOwner={persona.owner?.verified === true}
            />
          ) : (
            <section className={styles.ask} aria-labelledby="ask-title">
              <div className={styles.askHead}>
                <h2 id="ask-title" className={styles.askTitle}>
                  Ask {personaLabel}
                </h2>
                {persona.owner?.verified && (
                  <span className={`${styles.pill} ${styles.pillOk}`}>
                    <BadgeCheck size={14} strokeWidth={2} aria-hidden />
                    {ownerPublicLabel(persona.owner.network)}
                  </span>
                )}
              </div>
              <div className={styles.askShut}>
                <MessageCircleOff size={22} strokeWidth={1.75} aria-hidden />
                <p>
                  {askState === "unknown"
                    ? "Questions could not be loaded. Reload to try again."
                    : "Questions are not open on this card."}
                </p>
                {takesConversations && <small>You can still use Talk to {personaLabel}.</small>}
              </div>
            </section>
          )}
        </div>

        <section className={styles.trust} aria-labelledby="trust-title">
          <h2 id="trust-title" className={styles.trustTitle}>
            {CHAIN_UI ? "Who stands behind it" : "What you can check"}
          </h2>
          <div className={styles.parts}>
            {CHAIN_UI && (
              <TrustPart
                icon={<UserCheck size={17} strokeWidth={2} aria-hidden />}
                title="Owner on Concordium"
                text="Whether an identity-checked Concordium account stands behind this agent."
                verifyHref={verifyHref}
              >
                <OwnerFacts owner={persona.owner} />
              </TrustPart>
            )}
            <TrustPart
              icon={<Vault size={17} strokeWidth={2} aria-hidden />}
              title="Sealed vault"
              text="Whether Playdeck's sealed vault runs on genuine confidential hardware, and which code runs there."
              verifyHref={verifyHref}
            />
            {CHAIN_UI ? (
              <TrustPart
                icon={<ReceiptText size={17} strokeWidth={2} aria-hidden />}
                title="Receipts on Concordium"
                text="Whether the receipts for what this agent did are anchored on Concordium."
                verifyHref={verifyHref}
              />
            ) : (
              // The verify page shows the card's signature check in place of the chain checks, so the card names it too.
              <TrustPart
                icon={<IdCard size={17} strokeWidth={2} aria-hidden />}
                title="Signed Agent Card"
                text="Whether the card other agents read is signed with the agent's own key."
                verifyHref={verifyHref}
              />
            )}
          </div>
        </section>

        <div className={styles.address}>
          <LinkIcon size={16} strokeWidth={2} aria-hidden />
          <MiddleCut text={publicUrl} className={styles.addressText} />
          <button type="button" className="card-ctl" onClick={handleCopy}>
            {copied ? <Check size={15} strokeWidth={2} aria-hidden /> : <Copy size={15} strokeWidth={2} aria-hidden />}
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </article>

      {/* With the sheet open, the sheet shows this line itself. */}
      {shareError && !shareOpen && (
        <p className={styles.error} role="alert">
          {shareError}
        </p>
      )}

      {shareOpen && (
        <ShareSheet
          persona={persona}
          publicHref={publicHref}
          publicUrl={publicUrl}
          personaLabel={personaLabel}
          copied={copied}
          error={shareError}
          onCopy={handleCopy}
          onShare={handleNativeShare}
          onClose={() => setShareOpen(false)}
        />
      )}
    </main>
  );
}

type Owner = PublicPersona["owner"];

/** Said only as the API read it: verified means a registration on Concordium that is complete and not switched off. */
function ownerPill(owner: Owner): { tone: string; icon: ReactNode; label: string } {
  if (owner?.verified) {
    return {
      tone: styles.pillOk,
      icon: <BadgeCheck size={14} strokeWidth={2} aria-hidden />,
      label: ownerPublicLabel(owner.network),
    };
  }
  if (owner?.switched_off) {
    return {
      tone: styles.pillWarn,
      icon: <PowerOff size={13} strokeWidth={2} aria-hidden />,
      label: "Switched off by its owner",
    };
  }
  return {
    tone: styles.pillQuiet,
    icon: <CircleDashed size={13} strokeWidth={2} aria-hidden />,
    label: "Owner not verified yet",
  };
}

/** The owner's state beside the name. With `href` it opens the verify page, where a stranger runs the owner check. */
function OwnerState({ owner, href }: { owner: Owner; href: string | null }) {
  const { tone, icon, label } = ownerPill(owner);
  if (!href) {
    return (
      <span className={`${styles.pill} ${tone}`}>
        {icon}
        {label}
      </span>
    );
  }
  return (
    <NextLink className={`${styles.pill} ${styles.pillLink} ${tone}`} href={href}>
      {icon}
      {label}
      <ChevronRight size={13} strokeWidth={2} aria-hidden />
      <span className="sr-only">. Check it yourself</span>
    </NextLink>
  );
}

/**
 * What the owner badge means, in one sentence. It claims an account and never a checked person: on the test network
 * the identity behind an account is a test identity (lib/owner-words.ts).
 */
function ownerSentence(owner: Owner, canCheck: boolean): string {
  if (owner?.verified) {
    if (!CHAIN_UI) return ownerMeaning(owner.network);
    return canCheck
      ? "A Concordium account stands behind this agent. Anyone can check it."
      : "A Concordium account stands behind this agent.";
  }
  if (owner?.switched_off) return "Its owner switched this agent off on Concordium.";
  return "This agent has no verified owner on Concordium yet.";
}

function OwnerFacts({ owner }: { owner: Owner }) {
  if (!owner?.badge && !owner?.account) return null;
  return (
    <dl className={styles.facts}>
      {owner.badge && (
        <>
          <dt>Badge</dt>
          <dd>{owner.badge}</dd>
        </>
      )}
      {owner.account && (
        <>
          <dt>Account</dt>
          <dd>
            <a
              className={styles.link}
              href={explorerAccount(owner.account)}
              target="_blank"
              rel="noopener noreferrer"
              title={owner.account}
            >
              {shortAccount(owner.account)}
              <ExternalLink size={12} strokeWidth={2} aria-hidden />
              <span className="sr-only">(opens the Concordium explorer)</span>
            </a>
          </dd>
        </>
      )}
    </dl>
  );
}

function TrustPart({
  icon,
  title,
  text,
  verifyHref,
  children,
}: {
  icon: ReactNode;
  title: string;
  text: string;
  verifyHref: string | null;
  children?: ReactNode;
}) {
  return (
    <article className={styles.part}>
      <span className={styles.partIcon}>{icon}</span>
      <div className={styles.partBody}>
        <h3 className={styles.partTitle}>{title}</h3>
        <p className={styles.partText}>{text}</p>
        {children}
        {verifyHref && (
          <NextLink className={styles.link} href={verifyHref}>
            Check it<span className="sr-only">: {title.toLowerCase()}</span>
          </NextLink>
        )}
      </div>
    </article>
  );
}

function shortAccount(account: string): string {
  if (account.length <= ACCOUNT_KEEP * 2 + 1) return account;
  return `${account.slice(0, ACCOUNT_KEEP)}…${account.slice(-ACCOUNT_KEEP)}`;
}

function PublicAvatar({
  src,
  name,
  agentId,
  small = false,
}: {
  src?: string | null;
  name?: string | null;
  agentId?: string;
  small?: boolean;
}) {
  const normalized = useMemo(() => normalizeAvatar(src), [src]);
  return (
    <Face
      className={small ? "card-avatar card-avatar--small" : styles.face}
      seed={agentId || name}
      name={name}
      src={normalized}
      size={small ? 44 : PORTRAIT_SIZE}
    />
  );
}

/** Shows the whole text when it fits. When it does not, the cut falls before the last few characters. */
function MiddleCut({ text, className }: { text: string; className?: string }) {
  const classes = className ? `${className} card-mid` : "card-mid";
  if (text.length <= ADDRESS_TAIL * 2) return <span className={classes}>{text}</span>;
  return (
    <span className={classes} title={text}>
      <span className="card-mid-head">{text.slice(0, -ADDRESS_TAIL)}</span>
      <span className="card-mid-tail">{text.slice(-ADDRESS_TAIL)}</span>
    </span>
  );
}

function ShareSheet({
  persona,
  publicHref,
  publicUrl,
  personaLabel,
  copied,
  error,
  onCopy,
  onShare,
  onClose,
}: {
  persona: PublicPersona;
  publicHref: string;
  publicUrl: string;
  personaLabel: string;
  copied: boolean;
  error: string | null;
  onCopy: () => void;
  onShare: () => void;
  onClose: () => void;
}) {
  return (
    <div className="card-share" role="dialog" aria-modal="true" aria-label="Share your card">
      <div className="card-share-backdrop" aria-hidden />
      <section className="card-sheet">
        <span className="card-sheet-grabber" aria-hidden />
        <div className="card-sheet-head">
          <div>
            <h2>Share your card</h2>
            <p className="card-sheet-lede">Scan the code, or use the link below.</p>
          </div>
          <button type="button" className="card-sheet-close" onClick={onClose} aria-label="Close">
            <X size={18} strokeWidth={2} aria-hidden />
          </button>
        </div>
        <div className="card-sheet-who">
          <PublicAvatar src={persona.avatar_url} name={persona.name} agentId={persona.agent_id} small />
          <div>
            <strong>{persona.name}</strong>
            <small>
              <MiddleCut text={publicUrl} />
            </small>
          </div>
          {publicHref ? (
            <span className="card-sheet-qr">
              {/* The code sits on a white tile, so it is drawn in the page's ink on white, not the component's cream. */}
              <QrCodeImage value={publicHref} size={96} dark="#101114" light="#ffffff" />
            </span>
          ) : (
            <span aria-hidden />
          )}
        </div>
        <div className="card-address">
          <LinkIcon size={16} strokeWidth={2} aria-hidden />
          <MiddleCut text={publicUrl} className="card-address-text" />
          <button type="button" className="card-ctl" onClick={onCopy}>
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <button type="button" className="card-btn card-btn--main" onClick={onShare}>
          <Send size={16} strokeWidth={2} aria-hidden />
          More ways to share
        </button>
        {error && (
          <p className="card-error" role="alert">
            {error}
          </p>
        )}
        <div className="card-note">
          <ShieldCheck size={16} strokeWidth={2} aria-hidden />
          <span>Your email and phone stay hidden until you approve a request.</span>
        </div>
        <span className="sr-only">This share card is powered by {personaLabel}.</span>
      </section>
    </div>
  );
}
