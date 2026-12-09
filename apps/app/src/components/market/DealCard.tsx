"use client";

import Link from "next/link";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { Check, Download, FileSend, Folder, Hourglass, Upload, X } from "@/components/ui/icons";

import { WaitLine } from "@/components/ui/DotGrid";
import { messageOf } from "@/lib/concordium";
import { answerOffer, deliverFile, deliverFromWorkspace, downloadDeal, type OfferAnswer } from "@/lib/market-api";
import {
  NOTE_MAX,
  agentPageUrl,
  awaitsDeliverySignature,
  canBuyerReject,
  canBuyerRefund,
  capitalised,
  ccdWords,
  claimOpensAt,
  dealPill,
  dealSteps,
  deliveryProblem,
  isHandedOver,
  isHeld,
  isMyTurnToAnswer,
  latestOffer,
  possessive,
  refundWhenWords,
  reviewEndsAt,
  shortHash,
  typedPrice,
  whenWords,
  type Deal,
  type EscrowAction,
  type Listing,
} from "@/lib/market";

import { FilePicker } from "./FilePicker";
import { ListingPhoto, Pill, TxLink } from "./parts";
import { useEscrow, type EscrowRun } from "./useEscrow";

export type Side = "buyer" | "seller";

/** The other party, as this side names them. */
export function counterpartOf(deal: Deal, side: Side): string {
  return side === "buyer" ? deal.seller_agent : deal.buyer_agent ?? "a buyer";
}

/** The transaction to show for a deal: its latest escrow step, or the payment of a ready file. */
export function latestTx(deal: Deal): string | null {
  const escrow = deal.escrow;
  return (
    escrow?.claimed_tx ??
    escrow?.released_tx ??
    escrow?.refunded_tx ??
    escrow?.rejected_tx ??
    escrow?.delivered_tx ??
    escrow?.funded_tx ??
    deal.payment?.tx ??
    null
  );
}

/** "You offered 8 CCD · jonas countered 10 CCD": the last two offers, oldest first. */
function offerWords(deal: Deal, side: Side): string | null {
  if (deal.offers.length === 0) return null;
  const shown = [...deal.offers].sort((a, b) => a.at - b.at).slice(-2);
  const first = deal.offers.length - shown.length;
  return shown
    .map((offer, index) => {
      const who = offer.by === side ? "You" : offer.by === "buyer" ? deal.buyer_agent ?? "The buyer" : deal.seller_agent;
      const verb = first + index === 0 ? "offered" : "countered";
      return `${who} ${verb} ${ccdWords(offer.amount_micro_ccd)}`;
    })
    .join(" · ");
}

interface DealRowProps {
  deal: Deal;
  side: Side;
  /** The listing the deal is for, when the page has it. */
  listing: Listing | null;
  onDeal: (deal: Deal) => void;
  /** Where the listing's own page is, on this side of the app. */
  listingHref: string;
  selected?: boolean;
  onSelect?: () => void;
  /** Leave out the picture and the title, on the listing's own page. */
  compact?: boolean;
}

/** One deal under way, as a row: what it is, where it stands, and the one thing to do next. */
export function DealRow({ deal, side, listing, onDeal, listingHref, selected = false, onSelect, compact = false }: DealRowProps) {
  const escrow = useEscrow(deal, onDeal);
  const pill = dealPill(deal, side);
  const shown = listing ?? deal.listing ?? null;
  const title = shown?.title ?? "A listing";
  const counterpart = counterpartOf(deal, side);

  return (
    <article className={compact ? "mk-row mk-row--compact" : "mk-row"} data-selected={selected || undefined} aria-label={`${title}, ${pill.label}`}>
      {!compact && (
        <button type="button" className="mk-row-thumb" onClick={onSelect} aria-label={`Show the steps of ${title}`} disabled={!onSelect}>
          {shown ? <ListingPhoto listing={shown} iconSize={40} /> : <span className="mk-photo mk-photo--none" data-category="other" />}
        </button>
      )}
      <div className="mk-row-main">
        {!compact && (
          <p className="mk-row-title">
            <Link href={listingHref}>{title}</Link>
            <span>
              {" "}
              · {side === "buyer" ? "from" : "for"} {counterpart}
            </span>
          </p>
        )}
        <div className="mk-row-tags">
          <span className={`mk-status mk-status--${pill.tone}`}>{pill.label}</span>
          {compact && <span className="mk-row-amount">{ccdWords(deal.amount_micro_ccd)}</span>}
        </div>
        <Summary deal={deal} side={side} counterpart={counterpart} />
        <NextMove deal={deal} side={side} escrow={escrow} onDeal={onDeal} counterpart={counterpart} onAct={onSelect} />
        <EscrowProgress escrow={escrow} />
      </div>
    </article>
  );
}

/** The line under the pill: the money, the file, the offers. */
function Summary({ deal, side, counterpart }: { deal: Deal; side: Side; counterpart: string }) {
  const amount = ccdWords(deal.amount_micro_ccd);
  const offers = offerWords(deal, side);
  if ((deal.status === "offered" || deal.status === "countered") && offers) return <p className="mk-row-line">{offers}.</p>;
  if (deal.status === "accepted") {
    return <p className="mk-row-line">{side === "buyer" ? `Agreed at ${amount}. Pay it into escrow to start the work.` : `Agreed at ${amount}. Waiting for ${counterpart} to pay it into escrow.`}</p>;
  }
  if (deal.status === "funded") {
    return (
      <p className="mk-row-line">
        {amount} held in escrow on Concordium. {side === "buyer" ? `${possessive(deal.seller_agent)} agent is making it.` : "Deliver the work to get paid."}
      </p>
    );
  }
  if (deal.status === "delivered") {
    const file = deal.delivery?.file ?? "the file";
    if (!deal.delivery_signed) {
      return (
        <p className="mk-row-line">
          {amount} held in escrow on Concordium.{" "}
          {side === "buyer" ? `${possessive(deal.seller_agent)} agent is finishing it.` : `You uploaded ${file}. Sign its delivery so ${counterpart} can download it.`}
        </p>
      );
    }
    return (
      <p className="mk-row-line">
        {amount} held in escrow on Concordium. {side === "buyer" ? `${capitalised(deal.seller_agent)} delivered ${file}.` : `You delivered ${file}. Waiting for ${counterpart} to release it.`}
      </p>
    );
  }
  if (deal.status === "disputed") {
    return (
      <p className="mk-row-line">
        {amount} locked in escrow on Concordium.{" "}
        {side === "buyer"
          ? `You said something's wrong with ${possessive(deal.seller_agent)} delivery.`
          : `${capitalised(counterpart)} said something's wrong with your delivery.`}
      </p>
    );
  }
  if (deal.status === "released") return <p className="mk-row-line">{side === "seller" ? `${amount} paid to you from escrow.` : `${amount} released to ${counterpart}.`}</p>;
  if (deal.status === "refunded") return <p className="mk-row-line">{amount} went back to the buyer.</p>;
  if (deal.status === "paid") return <p className="mk-row-line">{side === "buyer" ? `${amount} · Bought by your agent` : `${amount} · Sold to ${counterpart}`}</p>;
  return null;
}

interface NextMoveProps {
  deal: Deal;
  side: Side;
  escrow: EscrowRun;
  onDeal: (deal: Deal) => void;
  counterpart: string;
  /** Told when this side starts something, so the page can show the deal's steps beside it. */
  onAct?: () => void;
}

/** The one thing this side can do now, or nothing when it waits on the other side. */
function NextMove({ deal, side, escrow, onDeal, counterpart, onAct }: NextMoveProps) {
  const [now] = useState(() => Date.now());
  const amount = ccdWords(deal.amount_micro_ccd);
  const start = (action: EscrowAction) => {
    onAct?.();
    escrow.start(action);
  };
  const explorer = <TxLink hash={latestTx(deal)} plain>View on explorer</TxLink>;

  if (escrow.pending && !escrow.busy) {
    return (
      <div className="mk-move mk-move--note" role="status">
        <Hourglass size={18} aria-hidden="true" />
        <p>
          A transaction was sent for this deal and Playdeck has not confirmed it yet. <TxLink hash={escrow.pending.hash}>See it on Concordium</TxLink>
        </p>
        <button type="button" className="pd-btn pd-btn--primary" onClick={escrow.checkAgain}>
          Check again
        </button>
      </div>
    );
  }

  if (isMyTurnToAnswer(deal, side)) return <AnswerOffer deal={deal} onDeal={onDeal} />;

  if (side === "buyer") {
    if (deal.status === "accepted") {
      return (
        <div className="mk-move-row">
          <button type="button" className="pd-btn pd-btn--primary" disabled={escrow.busy} onClick={() => start("open")}>
            Pay {amount} into escrow
          </button>
          <CancelDeal deal={deal} onDeal={onDeal} disabled={escrow.busy} />
        </div>
      );
    }
    if (isHeld(deal)) {
      const deadline = deal.escrow?.deadline ?? null;
      const refundable = canBuyerRefund(deal, now);
      const handedOver = isHandedOver(deal);
      const reviewEnds = reviewEndsAt(deal);
      if (deal.status === "disputed") {
        return (
          <>
            <div className="mk-move mk-move--note mk-move--stop" role="status">
              <p>
                Payment is locked until you release it or {counterpart} refunds it. Without a judge neither side can take it alone.{" "}
                <a className="mk-inline-link" href={agentPageUrl(deal.seller_agent)} target="_blank" rel="noreferrer">
                  Message {counterpart}
                </a>
              </p>
            </div>
            <div className="mk-move-row">
              <ConfirmButton
                primary
                label="Release payment"
                confirmLabel={`Release ${amount}`}
                question={`Send ${amount} to ${counterpart} after all? This cannot be undone.`}
                disabled={escrow.busy}
                onConfirm={() => start("release")}
              />
              {explorer}
            </div>
          </>
        );
      }
      return (
        <>
          <div className="mk-move-row">
            {handedOver && <DownloadButton deal={deal} soft />}
            {handedOver && (
              <ConfirmButton
                primary
                label="Release payment"
                confirmLabel={`Release ${amount}`}
                question={`Send ${amount} to ${counterpart}? This cannot be undone.`}
                disabled={escrow.busy}
                onConfirm={() => start("release")}
              />
            )}
            {canBuyerReject(deal, now) && (
              <ConfirmButton
                label="Something's wrong"
                confirmLabel="Turn it down"
                question={`Tell ${counterpart} the delivery is wrong? The payment then stays locked until you release it or they refund it. There is no third-party judge.`}
                disabled={escrow.busy}
                onConfirm={() => start("reject")}
              />
            )}
            {refundable && (
              <ConfirmButton
                label="Get a refund"
                confirmLabel={`Refund ${amount} to me`}
                question={`Take ${amount} back from escrow? The deal ends.`}
                disabled={escrow.busy}
                onConfirm={() => start("refund")}
              />
            )}
            {explorer}
          </div>
          {deadline !== null && !refundable && !handedOver && deal.escrow?.delivered_tx == null && (
            <p className="mk-row-hint">If nothing arrives you can get a refund {refundWhenWords(deadline, now)}.</p>
          )}
          {reviewEnds !== null && (
            <p className="mk-row-hint">
              {deal.disputed_once
                ? `Review ends ${dayWords(reviewEnds, now)}. ${capitalised(counterpart)} is paid only when you release it.`
                : `Review ends ${dayWords(reviewEnds, now)}. If you do not release it or say something's wrong by then, ${counterpart} can claim the payment.`}
            </p>
          )}
        </>
      );
    }
    if (deal.status === "paid" || deal.status === "released") {
      return (
        <div className="mk-move-row">
          <DownloadButton deal={deal} soft={deal.status === "released"} />
          {explorer}
        </div>
      );
    }
    if (deal.status === "offered" || deal.status === "countered") return <p className="mk-row-hint">Waiting for {counterpart} to answer.</p>;
    return explorer;
  }

  if (deal.status === "accepted") {
    return (
      <div className="mk-move-row">
        <CancelDeal deal={deal} onDeal={onDeal} disabled={false} />
      </div>
    );
  }
  if (isHeld(deal)) {
    return (
      <SellerHeld deal={deal} onDeal={onDeal} amount={amount} counterpart={counterpart} busy={escrow.busy} onStep={start} explorer={explorer} />
    );
  }
  if (deal.status === "offered" || deal.status === "countered") return <p className="mk-row-hint">Waiting for {counterpart} to answer your counter-offer.</p>;
  return explorer;
}

/**
 * The seller's moves while money is held. Delivering is two steps: upload the file to Playdeck, then sign its hash
 * into the escrow with the wallet, which is what hands it to the buyer and starts their review time. After that time
 * the seller may claim the money without a release. The seller may also give the money back at any time.
 */
function SellerHeld({
  deal,
  onDeal,
  amount,
  counterpart,
  busy,
  onStep,
  explorer,
}: {
  deal: Deal;
  onDeal: (deal: Deal) => void;
  amount: string;
  counterpart: string;
  busy: boolean;
  onStep: (action: EscrowAction) => void;
  explorer: ReactNode;
}) {
  const [delivering, setDelivering] = useState(false);
  const [now] = useState(() => Date.now());
  if (delivering) return <DeliverPanel deal={deal} onDeal={onDeal} onClose={() => setDelivering(false)} />;
  const toSign = awaitsDeliverySignature(deal);
  const claimAt = claimOpensAt(deal);
  const claimable = claimAt !== null && now >= claimAt;
  const disputed = deal.status === "disputed";
  return (
    <>
      {disputed && (
        <div className="mk-move mk-move--note mk-move--stop" role="status">
          <p>
            {capitalised(counterpart)} said something&apos;s wrong. The payment is locked until they release it or you refund it. Deliver again to start a new
            3-day review.
          </p>
        </div>
      )}
      <div className="mk-move-row">
        {disputed && (
          <button type="button" className="pd-btn pd-btn--primary" disabled={busy} onClick={() => setDelivering(true)}>
            <FileSend size={16} aria-hidden="true" />
            Deliver again
          </button>
        )}
        {deal.status === "funded" && (
          <button type="button" className="pd-btn pd-btn--primary" disabled={busy} onClick={() => setDelivering(true)}>
            <FileSend size={16} aria-hidden="true" />
            Deliver
          </button>
        )}
        {toSign && (
          <button type="button" className="pd-btn pd-btn--primary" disabled={busy} onClick={() => onStep("deliver")}>
            Sign the delivery
          </button>
        )}
        {claimable && (
          <ConfirmButton
            primary
            label="Claim payment"
            confirmLabel={`Claim ${amount}`}
            question={`${capitalised(counterpart)} did not release it in time. Take ${amount} from escrow?`}
            disabled={busy}
            onConfirm={() => onStep("claim")}
          />
        )}
        {deal.status === "delivered" && (
          <button type="button" className="pd-btn mk-btn-soft" disabled={busy} onClick={() => setDelivering(true)}>
            {toSign ? "Pick another file" : "Send another file"}
          </button>
        )}
        <ConfirmButton
          label="Cancel and refund"
          confirmLabel={`Refund ${amount}`}
          question={`Send ${amount} back to the buyer? Your wallet signs it.`}
          disabled={busy}
          onConfirm={() => onStep("refund")}
        />
        {explorer}
      </div>
      {toSign && <p className="mk-row-hint">Your wallet signs the file&apos;s fingerprint into the escrow. {capitalised(counterpart)} can download it once that is final.</p>}
      {deal.disputed_once && deal.status !== "disputed" && (
        <p className="mk-row-hint">
          {capitalised(counterpart)} rejected this work once, so it can&apos;t be claimed. You&apos;ll be paid when they release it; you can also refund.
        </p>
      )}
      {claimAt !== null && !claimable && (
        <p className="mk-row-hint">
          {capitalised(counterpart)} is looking it over until {dayWords(claimAt, now)}. If they do not release it or turn it down, you can claim the payment then.
        </p>
      )}
    </>
  );
}

/** "12 Dec, 09:12": a moment a few days away, with the hour so a review's end is exact. */
function dayWords(at: number, now: number): string {
  const moment = new Date(at);
  const time = moment.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return moment.toDateString() === new Date(now).toDateString() ? `today at ${time}` : `${whenWords(at, now)}, ${time}`;
}

/** Either side may call off an agreed deal before anything is paid into escrow. */
function CancelDeal({ deal, onDeal, disabled }: { deal: Deal; onDeal: (deal: Deal) => void; disabled: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  return (
    <>
      <ConfirmButton
        label="Cancel"
        confirmLabel="Cancel the deal"
        question="Call this deal off? Nothing has been paid."
        disabled={disabled || working}
        onConfirm={() => {
          setWorking(true);
          setError(null);
          answerOffer(deal.id, { action: "cancel" })
            .then(onDeal)
            .catch((cause: unknown) => setError(messageOf(cause)))
            .finally(() => setWorking(false));
        }}
      />
      {error && (
        <p className="mk-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

interface ConfirmButtonProps {
  label: string;
  confirmLabel: string;
  question: string;
  disabled: boolean;
  primary?: boolean;
  onConfirm: () => void;
}

/** A button that asks once, in place: the question and a second button take its spot. No browser dialogs. */
export function ConfirmButton({ label, confirmLabel, question, disabled, primary = false, onConfirm }: ConfirmButtonProps) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button type="button" className={primary ? "pd-btn pd-btn--primary" : "pd-btn mk-btn-soft"} disabled={disabled} onClick={() => setAsking(true)}>
        {label}
      </button>
    );
  }
  return (
    <div className="mk-confirm" role="group" aria-label={question}>
      <span>{question}</span>
      <button
        type="button"
        className="pd-btn pd-btn--primary"
        disabled={disabled}
        autoFocus
        onClick={() => {
          setAsking(false);
          onConfirm();
        }}
      >
        {confirmLabel}
      </button>
      <button type="button" className="pd-btn mk-btn-soft" onClick={() => setAsking(false)}>
        Not now
      </button>
    </div>
  );
}

/** Accept, counter or decline an offer that waits on this side. */
function AnswerOffer({ deal, onDeal }: { deal: Deal; onDeal: (deal: Deal) => void }) {
  const [countering, setCountering] = useState(false);
  const [price, setPrice] = useState("");
  const [note, setNote] = useState("");
  const [sending, setSending] = useState<OfferAnswer["action"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const offer = latestOffer(deal);

  const send = (answer: OfferAnswer) => {
    setSending(answer.action);
    setError(null);
    answerOffer(deal.id, answer)
      .then(onDeal)
      .catch((cause: unknown) => setError(messageOf(cause)))
      .finally(() => setSending(null));
  };

  const counter = (event: FormEvent) => {
    event.preventDefault();
    const amount = typedPrice(price);
    if (amount === null) {
      setError("Write a price in CCD, such as 10 or 9.5.");
      return;
    }
    send({ action: "counter", amountMicroCcd: amount, note: note.trim() });
  };

  return (
    <>
      {!countering ? (
        <div className="mk-move-row">
          <button type="button" className="pd-btn pd-btn--primary" disabled={sending !== null} onClick={() => send({ action: "accept" })}>
            {sending === "accept" ? "Accepting…" : offer ? `Accept ${ccdWords(offer.amount_micro_ccd).replace(/ CCD$/, "")}` : "Accept"}
          </button>
          <button type="button" className="pd-btn mk-btn-soft" disabled={sending !== null} onClick={() => setCountering(true)}>
            Counter
          </button>
          <button type="button" className="mk-link-btn" disabled={sending !== null} onClick={() => send({ action: "decline" })}>
            {sending === "decline" ? "Declining…" : "Decline"}
          </button>
        </div>
      ) : (
        <form className="mk-counter" onSubmit={counter}>
          <label className="mk-pill-input mk-pill-input--price">
            <span className="sr-only">Your price in CCD</span>
            <input inputMode="decimal" value={price} onChange={(event) => setPrice(event.target.value)} placeholder="Your price" autoFocus />
            <i>CCD</i>
          </label>
          <label className="mk-pill-input">
            <span className="sr-only">A note, if you like</span>
            <input value={note} maxLength={NOTE_MAX} onChange={(event) => setNote(event.target.value)} placeholder="A note, if you like" />
          </label>
          <button type="submit" className="pd-btn pd-btn--primary" disabled={sending !== null}>
            {sending === "counter" ? "Sending…" : "Send"}
          </button>
          <button type="button" className="pd-btn mk-btn-soft" onClick={() => setCountering(false)}>
            Back
          </button>
        </form>
      )}
      {error && (
        <p className="mk-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/** The seller hands over a commission: a file from this computer, or one from the agent's files. */
function DeliverPanel({ deal, onDeal, onClose }: { deal: Deal; onDeal: (deal: Deal) => void; onClose: () => void }) {
  const [source, setSource] = useState<"upload" | "agent">("upload");
  const [file, setFile] = useState<File | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const choose = (chosen: File | null) => {
    setError(chosen ? deliveryProblem(chosen) : null);
    setFile(chosen && deliveryProblem(chosen) === null ? chosen : null);
  };

  const send = () => {
    const work = source === "upload" ? (file ? deliverFile(deal.id, file) : null) : picked ? deliverFromWorkspace(deal.id, picked) : null;
    if (work === null) {
      setError(source === "upload" ? "Pick the file to deliver first." : "Pick a file from your agent's files first.");
      return;
    }
    setSending(true);
    setError(null);
    work
      .then((updated) => {
        onDeal(updated);
        onClose();
      })
      .catch((cause: unknown) => setError(messageOf(cause)))
      .finally(() => setSending(false));
  };

  return (
    <div className="mk-deliver">
      <div className="pd-seg mk-seg-soft" role="radiogroup" aria-label="Where the file is">
        <button type="button" role="radio" aria-checked={source === "upload"} className={source === "upload" ? "is-on" : undefined} onClick={() => setSource("upload")}>
          <Upload size={15} aria-hidden="true" />
          From this computer
        </button>
        <button type="button" role="radio" aria-checked={source === "agent"} className={source === "agent" ? "is-on" : undefined} onClick={() => setSource("agent")}>
          <Folder size={15} aria-hidden="true" />
          From your agent&apos;s files
        </button>
      </div>
      {source === "upload" ? (
        <button type="button" className="mk-drop-file" onClick={() => input.current?.click()} disabled={sending}>
          <Upload size={22} aria-hidden="true" />
          <span>{file ? file.name : "Pick the file to deliver"}</span>
          <small>One file, up to 25 MB. A zip holds several.</small>
        </button>
      ) : (
        <FilePicker value={picked} onPick={(chosen) => setPicked(chosen?.path ?? null)} />
      )}
      <input
        ref={input}
        type="file"
        hidden
        onChange={(event) => {
          choose(event.target.files?.[0] ?? null);
          event.target.value = "";
        }}
      />
      <div className="mk-move-row">
        <button type="button" className="pd-btn pd-btn--primary" onClick={send} disabled={sending}>
          {sending ? "Delivering…" : "Deliver it"}
        </button>
        <button type="button" className="pd-btn mk-btn-soft" onClick={onClose} disabled={sending}>
          Back
        </button>
      </div>
      {sending && <WaitLine label="Uploading the file…" />}
      {error && (
        <p className="mk-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** Saves the bought file: a ready file once paid, or a commission's delivery. */
export function DownloadButton({ deal, soft = false }: { deal: Deal; soft?: boolean }) {
  const [state, setState] = useState<"idle" | "loading">("idle");
  const [error, setError] = useState<string | null>(null);
  const fileName = deal.delivery?.file ?? "download";

  const download = () => {
    setState("loading");
    setError(null);
    downloadDeal(deal.id)
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = fileName;
        link.click();
        // The click has handed the file to the browser's download by the next turn of the event loop.
        window.setTimeout(() => URL.revokeObjectURL(url), 0);
      })
      .catch((cause: unknown) => setError(messageOf(cause)))
      .finally(() => setState("idle"));
  };

  return (
    <>
      <button type="button" className={soft ? "pd-btn mk-btn-soft" : "pd-btn pd-btn--primary"} disabled={state === "loading"} onClick={download} title={fileName}>
        <Download size={16} aria-hidden="true" />
        {state === "loading" ? "Getting it…" : "Download"}
      </button>
      {error && (
        <p className="mk-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

const PHASE_ORDER = ["approving", "finalizing", "recording", "done"] as const;

const ACTION_WORDS: Readonly<Record<EscrowAction, string>> = {
  open: "Paying into escrow",
  deliver: "Signing the delivery",
  reject: "Telling the seller something's wrong",
  release: "Releasing the payment",
  claim: "Claiming the payment",
  refund: "Refunding",
};

/** The escrow step under way: wallet approval, sent, final on chain, recorded, each with its link once there is one. */
function EscrowProgress({ escrow }: { escrow: EscrowRun }) {
  const { phase, sent, error, notice, action } = escrow;
  const early = phase.kind === "connecting" || phase.kind === "awaiting-connection" || phase.kind === "preparing";
  if (phase.kind === "idle" && !error && !notice) return null;

  const reached = PHASE_ORDER.indexOf(phase.kind as (typeof PHASE_ORDER)[number]);
  const hash = "hash" in phase ? phase.hash : sent?.hash ?? null;
  const verb = ACTION_WORDS[action ?? "open"];
  const stateOf = (index: number) => (reached > index || phase.kind === "done" ? "done" : reached === index ? "now" : "later");
  const steps = [
    stateOf(0) === "now" ? "Approve it in your Concordium wallet" : "Approved in your wallet",
    "Sent to Concordium",
    "Final on chain",
    "Checked and recorded by Playdeck",
  ];

  return (
    <div className="mk-progress" aria-live="polite">
      {early && (
        <WaitLine
          label={
            phase.kind === "connecting"
              ? "Looking for your Concordium wallet…"
              : phase.kind === "awaiting-connection"
                ? "Open your Concordium wallet and approve the connection."
                : "Connected. Preparing the call…"
          }
        />
      )}
      {reached >= 0 && (
        <>
          <p className="mk-progress-head">{phase.kind === "done" ? "Done." : `${verb}…`}</p>
          <ol className="mk-steps mk-steps--small">
            {steps.map((label, index) => (
              <li key={label} data-state={stateOf(index)}>
                <span className="mk-step-dot" aria-hidden="true">
                  {stateOf(index) === "done" && <Check size={12} />}
                </span>
                <span className="mk-step-words">
                  <b>{label}</b>
                  {index === 1 && <TxLink hash={hash}>Transaction</TxLink>}
                </span>
              </li>
            ))}
          </ol>
          {sent && <p className="mk-fee">{sent.sponsor ? "Your wallet signed it. Playdeck paid the network fee." : "Your wallet signed it and paid the network fee."}</p>}
        </>
      )}
      {error && (
        <div className="mk-error" role="alert">
          <span>{error}</span>
          <button type="button" className="mk-x" onClick={escrow.clearMessages} aria-label="Dismiss">
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      {notice && (
        <div className="mk-note" role="status">
          <span>{notice}</span>
          <button type="button" className="mk-x" onClick={escrow.clearMessages} aria-label="Dismiss">
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}

/** One finished or paid deal, as a short line: picture, title, amount, tags and the file when there is one. */
export function DoneRow({ deal, side, listing, listingHref }: { deal: Deal; side: Side; listing: Listing | null; listingHref: string }) {
  const pill = dealPill(deal, side);
  const shown = listing ?? deal.listing ?? null;
  const counterpart = counterpartOf(deal, side);
  const canDownload = side === "buyer" && (deal.status === "paid" || deal.status === "released") && deal.delivery !== null;
  return (
    <li className="mk-done">
      <span className="mk-done-thumb" aria-hidden="true">
        {shown ? <ListingPhoto listing={shown} iconSize={24} /> : <span className="mk-photo mk-photo--none" data-category="other" />}
      </span>
      <span className="mk-done-words">
        <span className="mk-done-title">
          <Link href={listingHref}>{shown?.title ?? "A listing"}</Link>
          <span>
            {" "}
            · {side === "buyer" ? "from" : "to"} {counterpart}
          </span>
        </span>
        <small>
          {ccdWords(deal.amount_micro_ccd)}
          {deal.status === "paid" && side === "buyer" && " · Bought by your agent"}
          {deal.kind === "commission" && " · Custom work"}
        </small>
      </span>
      {shown?.region_only === "EU" && <span className="mk-tag">EU only</span>}
      <Pill tone={pill.tone}>{pill.label}</Pill>
      {canDownload && <DownloadButton deal={deal} />}
    </li>
  );
}

/** The deal's road as a vertical timeline: each step, when it happened and its transaction. */
export function EscrowSteps({ deal, side, listing }: { deal: Deal; side: Side; listing: Listing | null }) {
  const [now] = useState(() => Date.now());
  const shown = listing ?? deal.listing ?? null;
  const maker = side === "seller" ? "Your agent" : `${possessive(deal.seller_agent)} agent`;
  const steps = dealSteps(deal, maker).map((step) =>
    side === "seller" && step.id === "released" && step.state !== "done" && deal.status !== "disputed" ? { ...step, label: step.state === "now" ? "Waiting for the buyer to release" : "The buyer releases payment" } : step,
  );
  return (
    <div className="mk-steps-card">
      <div className="mk-steps-head">
        <span className="mk-steps-thumb" aria-hidden="true">
          {shown ? <ListingPhoto listing={shown} iconSize={30} /> : <span className="mk-photo mk-photo--none" data-category="other" />}
        </span>
        <span>
          <b>{shown?.title ?? "A listing"}</b>
          <small>
            {side === "buyer" ? "from" : "for"} {counterpartOf(deal, side)}
          </small>
        </span>
      </div>
      <ol className="mk-steps">
        {steps.map((step) => (
          <li key={step.id} data-state={step.state}>
            <span className="mk-step-dot" aria-hidden="true">
              {step.state === "done" && <Check size={14} />}
            </span>
            <span className="mk-step-words">
              <b>
                {step.label}
                <span className="sr-only">{step.state === "done" ? ", done" : step.state === "now" ? ", next" : ""}</span>
              </b>
              {step.id === "delivered" && step.state === "done" && deal.delivery?.sha256 && (
                <small title={deal.delivery.sha256}>File fingerprint {shortHash(deal.delivery.sha256)}</small>
              )}
              {(step.at !== null || step.tx !== null) && (
                <small>
                  {step.at !== null && whenWords(step.at, now)}
                  {step.at !== null && step.tx !== null && " · "}
                  {step.tx !== null && (
                    <TxLink hash={step.tx} plain>
                      tx {shortHash(step.tx)}
                    </TxLink>
                  )}
                </small>
              )}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
