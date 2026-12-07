"use client";

import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { BadgeCheck, FileText, IdCard, LockKeyhole, MessagesSquare } from "@/components/ui/icons";

import { ApiError } from "@/lib/api";
import { messageOf } from "@/lib/concordium";
import { ownerPublicLabel } from "@/lib/owner-words";
import { MAX_QUESTION, askPersona, type AnswerSource } from "@/lib/public-persona";
import styles from "./card.module.css";

interface AskPersonaProps {
  userId: string;
  name: string;
  firstName: string;
  /** What the card was rendered with. Each answer brings a fresh reading, which then wins. */
  verifiedOwner: boolean;
}

interface Exchange {
  id: number;
  question: string;
  answer: string;
  sources: AnswerSource[];
}

// The count shows only near the limit, so a short question is not watched by a number.
const COUNT_FROM = MAX_QUESTION - 100;

const SOURCE_WORDS: Record<AnswerSource["kind"], string> = {
  profile: "From the card",
  memory: "Shared fact",
  note: "Their note",
};

const SOURCE_CLASS: Record<AnswerSource["kind"], string> = {
  profile: styles.source,
  memory: `${styles.source} ${styles.sourceMemory}`,
  note: `${styles.source} ${styles.sourceNote}`,
};

function sourceWords(source: AnswerSource): string {
  return source.kind === "note" ? SOURCE_WORDS.note : `${SOURCE_WORDS[source.kind]}: ${source.label}`;
}

/** The newest answer as a screen reader announces it: the answer, then where it came from. */
function spokenAnswer({ answer, sources }: Exchange): string {
  if (sources.length === 0) return answer;
  return `${answer} Where this answer came from: ${sources.map(sourceWords).join("; ")}.`;
}

function SourceIcon({ kind }: { kind: AnswerSource["kind"] }) {
  if (kind === "profile") return <IdCard size={13} strokeWidth={2} aria-hidden />;
  if (kind === "memory") return <LockKeyhole size={13} strokeWidth={2} aria-hidden />;
  return <FileText size={13} strokeWidth={2} aria-hidden />;
}

/** Questions any visitor may have, so a first visitor has somewhere to start. None is about a private fact. */
function suggestedQuestions(firstName: string): string[] {
  return [
    `What is ${firstName} working on?`,
    `Will ${firstName}'s agent pay or book anything without asking?`,
    `How can I reach ${firstName}?`,
  ];
}

/** The question pane on a public card. Shown only while the owner lets anyone ask. */
export function AskPersona({ userId, name, firstName, verifiedOwner }: AskPersonaProps) {
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isClosed, setIsClosed] = useState(false);
  const [isVerified, setIsVerified] = useState(verifiedOwner);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const asked = question.trim();
  const newest = exchanges.length > 0 ? exchanges[exchanges.length - 1] : null;

  async function ask(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (asked === "" || asking) return;
    setAsking(true);
    setError(null);
    try {
      const reply = await askPersona(userId, asked);
      setExchanges((current) => [
        ...current,
        { id: current.length, question: asked, answer: reply.answer, sources: reply.sources },
      ]);
      setIsVerified(reply.verified_owner);
      setQuestion("");
    } catch (cause) {
      // 404: the owner switched questions off after this card was drawn.
      if (cause instanceof ApiError && cause.status === 404) {
        setIsClosed(true);
        return;
      }
      console.error("asking the agent from its public card failed", cause);
      setError(messageOf(cause));
    } finally {
      setAsking(false);
    }
  }

  function askOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends, as in a chat; Shift and Enter starts a new line. A key pressed while an input method is
    // still composing a word belongs to that word.
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void ask();
  }

  // A suggestion only fills the box: the visitor reads it, may change it, and sends it themselves.
  function fillWithSuggestion(text: string) {
    setQuestion(text);
    inputRef.current?.focus();
  }

  return (
    <section className={styles.ask} aria-labelledby="ask-title">
      <div className={styles.askHead}>
        <h2 id="ask-title" className={styles.askTitle}>
          Ask {firstName}&apos;s agent
        </h2>
        {isVerified && (
          <span className={`${styles.pill} ${styles.pillOk}`}>
            <BadgeCheck size={14} strokeWidth={2} aria-hidden />
            {ownerPublicLabel()}
          </span>
        )}
      </div>
      <p className={styles.lede}>Answers come only from what {name} chose to share.</p>

      {!isClosed && (
        <ul className={styles.suggestions} aria-label="Suggested questions">
          {suggestedQuestions(firstName).map((text) => (
            <li key={text}>
              <button type="button" className={styles.suggestion} onClick={() => fillWithSuggestion(text)} disabled={asking}>
                {text}
              </button>
            </li>
          ))}
        </ul>
      )}

      {exchanges.length > 0 ? (
        <ol className={styles.thread}>
          {exchanges.map((exchange) => (
            <li key={exchange.id} className={styles.turn}>
              <p className={styles.question}>{exchange.question}</p>
              <p className={styles.answer}>{exchange.answer}</p>
              {exchange.sources.length > 0 && (
                <ul className={styles.sources} aria-label="Where this answer came from">
                  {exchange.sources.map((source, index) => (
                    <li key={`${source.kind}-${index}`} className={SOURCE_CLASS[source.kind]}>
                      <SourceIcon kind={source.kind} />
                      <span>{sourceWords(source)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ol>
      ) : (
        !isClosed && (
          <p className={styles.waiting}>
            <MessagesSquare size={16} strokeWidth={2} aria-hidden />
            No questions yet.
          </p>
        )
      )}

      {/* Mounted from the start: a live region that appears together with its text is not read out, which is how
          the first answer went unannounced. */}
      <p className="sr-only" role="status">
        {newest ? spokenAnswer(newest) : ""}
      </p>

      {isClosed ? (
        <p className={styles.closed}>{firstName} is not taking questions right now.</p>
      ) : (
        <form className={styles.form} onSubmit={(event) => void ask(event)}>
          <label htmlFor="ask-question" className="sr-only">
            Your question
          </label>
          {/* Read-only, not disabled, while a question is out: a disabled box loses the focus, and the visitor would
              have to find it again. */}
          <textarea
            ref={inputRef}
            id="ask-question"
            className={styles.input}
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            onKeyDown={askOnEnter}
            placeholder={`Ask about ${firstName}'s work or how to reach them`}
            rows={2}
            maxLength={MAX_QUESTION}
            readOnly={asking}
            aria-busy={asking}
          />
          <div className={styles.formFoot}>
            <span className={styles.count} aria-live="polite">
              {question.length >= COUNT_FROM ? `${question.length}/${MAX_QUESTION}` : ""}
            </span>
            <button type="submit" className={`${styles.talk} ${styles.send}`} disabled={asking || asked === ""}>
              {asking ? "Asking…" : "Ask"}
            </button>
          </div>
        </form>
      )}

      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
