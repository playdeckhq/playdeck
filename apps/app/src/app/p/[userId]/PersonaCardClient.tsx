"use client";

import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import {
  BadgeCheck,
  Briefcase,
  CalendarDays,
  Check,
  ChevronLeft,
  Copy,
  Link as LinkIcon,
  MessageCircle,
  Send,
  Share2,
  ShieldCheck,
  X,
} from "lucide-react";
import { QrCode as QrCodeImage } from "@/components/QrCode";
import { Monogram } from "@/components/ui";
import { getSupabase } from "@/lib/supabase";
import { clientOrigin } from "@/lib/origin";
import type { PublicPersona } from "./utils";
import { normalizeAvatar, hashHue, initials } from "./utils";
import { authFetch, apiFailure } from "@/lib/api";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

// The origin of an open page never changes, so there is nothing to listen for.
const subscribeToNothing = () => () => {};
const noOriginOnServer = () => null;

// How many characters of the address stay visible after the cut: enough to tell two cards apart.
const ADDRESS_TAIL = 6;

interface PersonaCardClientProps {
  persona: PublicPersona;
  userId: string;
}

export function PersonaCardClient({ persona, userId }: PersonaCardClientProps) {
  const router = useRouter();

  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);

  const firstName = persona.name?.split(" ")[0] || "this person";
  const personaLabel = `${firstName}'s persona`;
  const subline = [persona.title, persona.organization].filter(Boolean).join(" · ");
  const bio = persona.description?.trim() || "";
  // Every button on the card starts a conversation with the persona, booking included, so the owner's
  // "start a conversation" switch takes all of them away.
  const takesConversations = persona.visibility?.chat !== false;
  const showBooking = takesConversations && persona.visibility?.calendar !== false;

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
        await navigator.share({ url, title: `${persona.name} - Persona` });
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
    <main className="card-col">
      <header className="card-top">
        <span className="card-brand">
          <Monogram size="sm" />
          <span className="card-wordmark">
            play<b>deck</b>
          </span>
        </span>
        <nav className="card-controls" aria-label="Card controls">
          <button type="button" className="card-ctl" onClick={() => router.back()}>
            <ChevronLeft size={16} strokeWidth={2} aria-hidden />
            Back
          </button>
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
        </nav>
      </header>

      <section className="card-person">
        <PublicAvatar src={persona.avatar_url} name={persona.name} agentId={persona.agent_id} />
        <h1 className="card-name">{persona.name}</h1>
        {/* Said only when it is true: a registration on Concordium that is complete and not switched off. */}
        {persona.owner?.verified ? (
          <p className="card-owner">
            <span
              className="card-chip"
              title={persona.owner.badge ? `Badge ${persona.owner.badge} on Concordium ${persona.owner.network ?? ""}` : undefined}
            >
              <BadgeCheck size={14} strokeWidth={2} aria-hidden />
              Verified owner
            </span>
          </p>
        ) : persona.owner?.switched_off ? (
          <p className="card-owner">Switched off by its owner</p>
        ) : (
          <p className="card-owner">Owner not verified yet</p>
        )}
        {subline && <p className="card-role">{subline}</p>}
        {bio && <p className="card-bio">{bio}</p>}
      </section>

      {takesConversations ? (
        <div className="card-actions">
          <button
            type="button"
            className="card-btn card-btn--main"
            onClick={handleConnect}
            disabled={connecting}
          >
            Talk to {personaLabel}
          </button>
          <ul className="card-rows">
            {showBooking && (
              <li>
                <button type="button" className="card-row" onClick={handleConnect} disabled={connecting}>
                  <span className="card-ico" aria-hidden>
                    <CalendarDays size={16} strokeWidth={2} />
                  </span>
                  Book a call
                </button>
              </li>
            )}
            <li>
              <button type="button" className="card-row" onClick={handleConnect} disabled={connecting}>
                <span className="card-ico card-ico--sky" aria-hidden>
                  <MessageCircle size={16} strokeWidth={2} />
                </span>
                Send a message
              </button>
            </li>
            <li>
              <button type="button" className="card-row" onClick={handleConnect} disabled={connecting}>
                <span className="card-ico card-ico--coral" aria-hidden>
                  <Briefcase size={16} strokeWidth={2} />
                </span>
                Ask about their work
              </button>
            </li>
          </ul>
        </div>
      ) : (
        <p className="card-closed">{firstName} is not taking conversations from this card.</p>
      )}

      {connectError && (
        <p className="card-error" role="alert">
          {connectError}
        </p>
      )}

      <div className="card-address">
        <LinkIcon size={16} strokeWidth={2} aria-hidden />
        <MiddleCut text={publicUrl} className="card-address-text" />
        <button type="button" className="card-ctl" onClick={handleCopy}>
          {copied ? <Check size={15} strokeWidth={2} aria-hidden /> : <Copy size={15} strokeWidth={2} aria-hidden />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>

      {/* With the sheet open, the sheet shows this line itself. */}
      {shareError && !shareOpen && (
        <p className="card-error" role="alert">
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
  const [errored, setErrored] = useState(false);
  const normalized = useMemo(() => normalizeAvatar(src), [src]);
  const imageSrc = errored ? null : normalized;
  const hue = useMemo(() => hashHue(agentId || name || ""), [agentId, name]);

  return (
    <span
      className={small ? "card-avatar card-avatar--small" : "card-avatar"}
      style={
        imageSrc
          ? undefined
          : { background: `linear-gradient(135deg, hsl(${hue} 55% 72%), hsl(${(hue + 34) % 360} 58% 56%))` }
      }
    >
      {imageSrc ? (
        <img
          src={imageSrc}
          alt={name ?? ""}
          referrerPolicy="no-referrer"
          onError={() => setErrored(true)}
        />
      ) : (
        <span>{initials(name)}</span>
      )}
    </span>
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
