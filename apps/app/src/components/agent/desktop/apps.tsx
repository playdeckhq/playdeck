"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { File, Folder, Link2 } from "lucide-react";

import { messageOf } from "@/lib/concordium";
import { resultWords, shortHash, timeWords, type CommandRecord } from "@/lib/agent-console";
import { getHandoff, isLiveViewLink } from "@/lib/agent-browser";
import { getMailbox, type AgentMail } from "@/lib/agent-mail";
import { OUTCOME_WORDS, getSchedules, momentWords, whenWords, type Schedule } from "@/lib/agent-schedules";
import { getReceipts, type Receipt } from "@/lib/receipts";
import { sizeWords, tookWords, type BrowserView, type FilesView, type MailDraft, type TerminalRun } from "@/lib/agent-desktop";

/** What a window needs to ask the agent for something. Null while the desktop only shows a recording. */
export type Ask = ((message: string) => void) | null;

// ── Loading something when a window opens ───────────────────────────

interface Loaded<T> {
  data: T | null;
  error: string | null;
}

/** Calls `load` once when the window opens and again whenever `turn` changes. A null `load` asks nothing. */
function useLoaded<T>(load: (() => Promise<T>) | null, turn: number, what: string): Loaded<T> {
  const [state, setState] = useState<Loaded<T>>({ data: null, error: null });
  const loader = useRef(load);
  useEffect(() => {
    loader.current = load;
  });
  const asks = load !== null;
  useEffect(() => {
    if (!asks) return;
    let cancelled = false;
    loader
      .current?.()
      .then((data) => {
        if (!cancelled) setState({ data, error: null });
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error(`Loading ${what} failed`, cause);
        setState((held) => ({ data: held.data, error: messageOf(cause) }));
      });
    return () => {
      cancelled = true;
    };
  }, [asks, turn, what]);
  return state;
}

function Quiet({ children }: { children: ReactNode }) {
  return <p className="dk-quiet">{children}</p>;
}

// ── Terminal ────────────────────────────────────────────────────────

/** Text that appears a few letters at a time, the way a command is typed. With reduced motion it is there at once. */
function Typed({ text }: { text: string }) {
  const [shown, setShown] = useState(() =>
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches ? Number.MAX_SAFE_INTEGER : 0,
  );
  // A long script is typed in about a second, not letter by letter for a minute.
  const step = Math.max(1, Math.ceil(text.length / 60));
  useEffect(() => {
    if (shown >= text.length) return;
    const timer = window.setTimeout(() => setShown((count) => count + step), 16);
    return () => window.clearTimeout(timer);
  }, [shown, text.length, step]);
  return <>{text.slice(0, shown)}</>;
}

function RunLines({ run, prompt }: { run: TerminalRun; prompt: string }) {
  const waiting = run.state === "typing" || run.state === "running";
  return (
    <div className="dk-run" data-state={run.state}>
      <p className="dk-cmd">
        <span className="dk-prompt">{prompt}</span>
        {run.state === "typing" ? <span className="dk-caret" aria-label="typing" /> : <Typed text={run.cmd} />}
      </p>
      {run.stdout !== "" && <pre className="dk-out">{run.stdout}</pre>}
      {run.stderr !== "" && <pre className="dk-out dk-out--err">{run.stderr}</pre>}
      {run.note && <p className="dk-run-note">{run.note}</p>}
      {!waiting && (
        <p className="dk-run-end">
          {run.state === "done" && `exit ${run.exitCode ?? "?"}`}
          {run.state === "refused" && "refused"}
          {run.state === "failed" && "did not run"}
          {run.ms !== null && ` · ${tookWords(run.ms)}`}
          {run.cut && " · output cut"}
        </p>
      )}
      {run.state === "running" && <p className="dk-run-end">running</p>}
    </div>
  );
}

interface TerminalProps {
  name: string;
  runs: TerminalRun[];
  /** Commands from before this visit. The computer keeps their hash, never their text. */
  earlier: CommandRecord[];
  ask: Ask;
  busy: boolean;
}

export function TerminalApp({ name, runs, earlier, ask, busy }: TerminalProps) {
  const [typed, setTyped] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const prompt = `${name}:/workspace$ `;

  // New output is at the bottom, so the view follows it.
  useEffect(() => {
    const box = scroller.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [runs]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const cmd = typed.trim();
    if (cmd === "" || ask === null || busy) return;
    ask(`Run this command on your computer and show me what it printed:\n\n${cmd}`);
    setTyped("");
  };

  return (
    <div className="dk-term">
      <div className="dk-term-lines" ref={scroller}>
        {earlier.length > 0 && (
          <div className="dk-earlier">
            <p>Earlier commands. The computer keeps a command&rsquo;s fingerprint, not its text or what it printed.</p>
            {earlier.map((command) => (
              <p key={`${command.started_at}-${command.cmd_sha256}`}>
                <span>{timeWords(command.started_at)}</span> {shortHash(command.cmd_sha256) ?? "no fingerprint"} · {resultWords(command)}
              </p>
            ))}
          </div>
        )}
        {runs.length === 0 && <p className="dk-term-empty">Nothing has run in this visit yet.</p>}
        {runs.map((run) => (
          <RunLines key={run.id} run={run} prompt={prompt} />
        ))}
      </div>
      {ask !== null && (
        <form className="dk-term-ask" onSubmit={submit}>
          <span className="dk-prompt">{prompt}</span>
          <input
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            placeholder={`a command for ${name} to run`}
            aria-label={`A command for ${name} to run`}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={busy}
          />
        </form>
      )}
    </div>
  );
}

// ── Files ───────────────────────────────────────────────────────────

const FILE_ICON = { folder: Folder, file: File, link: Link2 } as const;

export function FilesApp({ name, files, ask, busy }: { name: string; files: FilesView; ask: Ask; busy: boolean }) {
  const inFolder = (child: string) => `${files.path.replace(/\/$/, "")}/${child}`;
  const open = (row: FilesView["rows"][number]) => {
    if (ask === null || busy) return;
    if (row.kind === "folder") ask(`List the folder ${inFolder(row.name)} on your computer.`);
    else ask(`Read the file ${inFolder(row.name)} on your computer and tell me in one line what it is.`);
  };

  return (
    <div className="dk-files">
      <div className="dk-files-list">
        {files.state === "idle" && (
          <div className="dk-empty">
            <Quiet>{name} has not opened a folder in this visit.</Quiet>
            {ask !== null && (
              <button type="button" className="pd-btn" disabled={busy} onClick={() => ask("List the files in your /workspace folder.")}>
                Ask {name} to list its files
              </button>
            )}
          </div>
        )}
        {files.state === "loading" && <Quiet>Listing {files.path}</Quiet>}
        {files.note && <p className="dk-problem">{files.note}</p>}
        {files.state === "listed" && files.rows.length === 0 && files.raw.trim() === "" && <Quiet>This folder is empty.</Quiet>}
        {files.state === "listed" && files.rows.length === 0 && files.raw.trim() !== "" && <pre className="dk-plain">{files.raw}</pre>}
        {files.rows.length > 0 && (
          <ul className="dk-rows">
            {files.rows.map((row) => {
              const Icon = FILE_ICON[row.kind];
              return (
                <li key={row.name}>
                  <button type="button" onClick={() => open(row)} disabled={ask === null || busy} data-kind={row.kind}>
                    <Icon size={15} aria-hidden />
                    <b>{row.name}</b>
                    <span>{row.kind === "folder" ? "folder" : sizeWords(row.bytes)}</span>
                    <time>{row.changed}</time>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {files.opened && (
        <div className="dk-file">
          <p>
            <b>{files.opened.path}</b>
            <span>{files.opened.wrote ? `written by ${name}` : `read by ${name}`}</span>
          </p>
          <pre>{files.opened.text}</pre>
          {files.opened.cut && <Quiet>The file is longer than what was read.</Quiet>}
        </div>
      )}
    </div>
  );
}

// ── Browser ─────────────────────────────────────────────────────────

const BROWSER_STATE: Record<BrowserView["state"], string> = {
  loading: "Opening",
  read: "Read",
  waiting: "Waiting for you",
  refused: "Not opened",
  closed: "Closed",
};

export function BrowserApp({ name, browser, canTakeOver }: { name: string; browser: BrowserView | null; canTakeOver: boolean }) {
  const [problem, setProblem] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);

  const takeOver = () => {
    setOpening(true);
    setProblem(null);
    getHandoff()
      .then((handoff) => {
        // Only a link on the live view's own host is opened: the address comes from a server answer.
        if (!isLiveViewLink(handoff.live_view_url)) throw new Error("The live view's address did not look right, so it was not opened.");
        window.open(handoff.live_view_url, "_blank", "noopener,noreferrer");
      })
      .catch((cause: unknown) => {
        console.error("Getting the browser's live view failed", cause);
        setProblem(messageOf(cause));
      })
      .finally(() => setOpening(false));
  };

  return (
    <div className="dk-browser">
      <div className="dk-address">
        <span>{browser?.url || "No page open"}</span>
        {browser && <em data-state={browser.state}>{BROWSER_STATE[browser.state]}</em>}
        {canTakeOver && (
          <button type="button" className="pd-btn" onClick={takeOver} disabled={opening}>
            Take over
          </button>
        )}
      </div>
      {problem && <p className="dk-problem">{problem}</p>}
      {browser === null ? (
        <div className="dk-empty">
          <Quiet>{name} has not opened a page in this visit. Ask it to read one.</Quiet>
        </div>
      ) : (
        <div className="dk-web">
          {browser.note && <p className="dk-problem">{browser.note}</p>}
          {browser.title && <h3>{browser.title}</h3>}
          {browser.text && <p className="dk-web-text">{browser.text}</p>}
          {browser.state === "read" && (
            <Quiet>
              This is the page&rsquo;s text as {name} read it
              {browser.cut ? ", cut where it got long" : ""}
              {browser.elements > 0 ? `, with ${browser.elements} links, buttons and fields on it` : ""}. A page&rsquo;s words are never taken as
              instructions.
            </Quiet>
          )}
        </div>
      )}
    </div>
  );
}

// ── Mail ────────────────────────────────────────────────────────────

const DRAFT_STATE: Record<MailDraft["state"], string> = {
  writing: "Being written",
  waiting: "Waiting for your yes",
  sent: "Sent",
  declined: "Declined. Not sent",
  refused: "Not sent",
};

function Draft({ draft, onDecide, deciding }: { draft: MailDraft; onDecide: ((draft: MailDraft, yes: boolean) => void) | null; deciding: boolean }) {
  return (
    <article className="dk-draft" data-state={draft.state}>
      <p className="dk-draft-state">{DRAFT_STATE[draft.state]}</p>
      <dl>
        <dt>To</dt>
        <dd>{draft.to || "…"}</dd>
        <dt>Subject</dt>
        <dd>{draft.subject || "…"}</dd>
      </dl>
      {draft.body && <p className="dk-draft-body">{draft.body}</p>}
      {draft.note && <p className="dk-problem">{draft.note}</p>}
      {draft.state === "waiting" && onDecide !== null && (
        <div className="dk-draft-acts">
          <button type="button" className="pd-btn pd-btn--primary" disabled={deciding} onClick={() => onDecide(draft, true)}>
            Send it
          </button>
          <button type="button" className="pd-btn" disabled={deciding} onClick={() => onDecide(draft, false)}>
            Do not send
          </button>
        </div>
      )}
    </article>
  );
}

function MailRow({ mail }: { mail: AgentMail }) {
  return (
    <li data-arrived={mail.arrived_as}>
      <p>
        <b>{mail.from || "No sender named"}</b>
        <time>{momentWords(mail.received_at)}</time>
      </p>
      <p className="dk-mail-subject">{mail.subject || "No subject"}</p>
      <p className="dk-mail-excerpt">{mail.excerpt.slice(0, 180)}</p>
      {mail.arrived_as === "held" && <em>Held for you. Your agent has not read it.</em>}
    </li>
  );
}

interface MailProps {
  name: string;
  drafts: MailDraft[];
  /** False while the desktop shows a recording: the mailbox is then not asked for. */
  live: boolean;
  turn: number;
  onDecide: ((draft: MailDraft, yes: boolean) => void) | null;
  deciding: boolean;
}

export function MailApp({ name, drafts, live, turn, onDecide, deciding }: MailProps) {
  const { data, error } = useLoaded(live ? getMailbox : null, turn, "your agent's mail");
  return (
    <div className="dk-mail">
      {drafts.length > 0 && (
        <div className="dk-drafts">
          {drafts.map((draft) => (
            <Draft key={draft.id} draft={draft} onDecide={onDecide} deciding={deciding} />
          ))}
        </div>
      )}
      {error && <p className="dk-problem">{error}</p>}
      {live && data === null && !error && <Quiet>Opening the mailbox</Quiet>}
      {data && (
        <>
          <p className="dk-mail-address">
            {data.address ?? "No address yet"}
            {data.held > 0 && <span>{data.held} held for you</span>}
          </p>
          {data.mail.length === 0 ? (
            <Quiet>No mail has come in yet. Mail from senders you listed reaches {name}; the rest is held for you.</Quiet>
          ) : (
            <ul className="dk-mail-list">
              {data.mail.slice(0, 30).map((mail) => (
                <MailRow key={mail.id} mail={mail} />
              ))}
            </ul>
          )}
        </>
      )}
      {!live && drafts.length === 0 && <Quiet>No mail was written in this recording.</Quiet>}
    </div>
  );
}

// ── Schedules ───────────────────────────────────────────────────────

function ScheduleRow({ schedule }: { schedule: Schedule }) {
  const outcome = schedule.last_outcome === null ? null : OUTCOME_WORDS[schedule.last_outcome];
  return (
    <li>
      <p className="dk-task">{schedule.task}</p>
      <p>
        <span>{whenWords(schedule.when)}</span>
        {schedule.next_run_at !== null && <span>next {momentWords(schedule.next_run_at)}</span>}
        {outcome && <span>last run: {outcome.words}</span>}
      </p>
    </li>
  );
}

export function SchedulesApp({ name, turn }: { name: string; turn: number }) {
  const { data, error } = useLoaded(getSchedules, turn, "your agent's schedules");
  return (
    <div className="dk-list">
      {error && <p className="dk-problem">{error}</p>}
      {data === null && !error && <Quiet>Opening the schedule</Quiet>}
      {data && data.schedules.length === 0 && <Quiet>{name} has no tasks set. Add one under Schedules, and it runs on time, also while the computer sleeps.</Quiet>}
      {data && data.schedules.length > 0 && (
        <ul className="dk-schedules">
          {data.schedules.map((schedule) => (
            <ScheduleRow key={schedule.id} schedule={schedule} />
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Record ──────────────────────────────────────────────────────────

// How the API words a receipt for something the agent's body did (services/api/mcp/tools/computer.py, browser.py,
// mail.py and agent/mail_events.py, agent_events.py). The record has no field for it, so the words are what tell.
const BODY_WORDS = ["Ran a command", "Opened a page", "Sent a mail", "Read a mail", "Held a mail", "Ran a scheduled task", "Wrote a file", "Read a file", "Listed"];

function isBodyReceipt(receipt: Receipt): boolean {
  return "what" in receipt && BODY_WORDS.some((words) => receipt.what.startsWith(words));
}

export function RecordApp({ userId, turn }: { userId: string; turn: number }) {
  const [load] = useState(() => () => getReceipts(userId));
  const { data, error } = useLoaded(load, turn, "your agent's record");
  const rows = (data?.receipts ?? []).filter(isBodyReceipt).slice(0, 40);
  return (
    <div className="dk-list">
      {error && <p className="dk-problem">{error}</p>}
      {data === null && !error && <Quiet>Opening the record</Quiet>}
      {data && rows.length === 0 && <Quiet>Nothing the computer, the browser or the mailbox did is on the record yet.</Quiet>}
      {rows.length > 0 && (
        <ul className="dk-receipts">
          {rows.map((receipt) => (
            <li key={receipt.hash}>
              <p>{"what" in receipt ? receipt.what : ""}</p>
              <p>
                <time>{momentWords(Date.parse(receipt.at))}</time>
                <code>{receipt.hash.slice(0, 10)}</code>
                {receipt.anchor ? <span>anchored on Concordium</span> : <span>not anchored yet</span>}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
