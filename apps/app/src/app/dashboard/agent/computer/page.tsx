"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { Bot, Globe, Moon, Package, PowerOff, Sun, Sunrise, Sunset, WifiOff, type LucideIcon } from "lucide-react";

import { WaitLine } from "@/components/ui/DotGrid";
import { useDashboard } from "@/contexts/DashboardContext";
import {
  MODE_WORDS,
  NETWORK_MODES,
  computerPhase,
  durationWords,
  elapsedWords,
  getAgent,
  getComputer,
  isCommandStatus,
  isNetworkMode,
  isSettling,
  isoWords,
  minutesWords,
  resultWords,
  saveComputer,
  setNetworkMode,
  shortHash,
  sizeWords,
  sleepComputer,
  statusWords,
  timeWords,
  type AgentOverview,
  type CommandRecord,
  type ComputerAnswer,
  type ComputerPhase,
  type ComputerReport,
  type NetworkMode,
} from "@/lib/agent-console";
import { CHAIN_UI } from "@/lib/chainUi";
import { messageOf } from "@/lib/concordium";
import { AgentFrame, LoadFailed, Seal, SwitchedOff } from "../AgentFrame";

const TITLE = "Computer";
const INTRO =
  "Your agent's own Linux computer. It wakes when your agent runs a command and sleeps after a while with nothing " +
  "to do. Its work folder is saved before it sleeps and comes back when it wakes.";

/** How often the page checks again while the computer is starting or going to sleep. */
const POLL_MS = 5_000;

/** /dashboard/agent/computer: what the agent's computer is doing, its internet access, and the commands it ran. */
export default function ComputerRoute() {
  if (!CHAIN_UI) return <SwitchedOff title={TITLE} />;
  return <ComputerPage />;
}

interface PageData {
  overview: AgentOverview;
  /** Null when there is no live agent to ask about. */
  computer: ComputerAnswer | null;
}

/**
 * The agent first, then its computer. The computer is asked about only when there is a live agent, so a missing or
 * half-made one is told in the page's own words and not as a failed load. Asking never wakes the computer.
 */
async function loadPage(): Promise<PageData> {
  const overview = await getAgent();
  const { agent } = overview;
  const live = overview.configured && overview.level !== "off" && agent !== null && agent.state !== "creating";
  return { overview, computer: live ? await getComputer() : null };
}

function ComputerPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [data, setData] = useState<PageData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Each load is a turn; a turn is settled once its answer, or its failure, is in.
  const [turn, setTurn] = useState(0);
  const [settledTurn, setSettledTurn] = useState(-1);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    loadPage()
      .then((loaded) => {
        if (cancelled) return;
        setData(loaded);
        setLoadError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading your agent's computer failed", cause);
        setLoadError(messageOf(cause));
      })
      .finally(() => {
        if (!cancelled) setSettledTurn(turn);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  const reload = useCallback(() => setTurn((current) => current + 1), []);
  const loading = settledTurn !== turn;

  const phase = data?.computer ? computerPhase(data.computer.status.computer) : null;
  // A failed check stops the checking: the owner sees the failure and tries again by hand.
  const settling = phase !== null && isSettling(phase) && loadError === null;

  // Starting and going to sleep end by themselves within seconds, so the page checks again until they have. One
  // check at a time: the next is set only once the last has landed.
  useEffect(() => {
    if (!settling || loading) return;
    const timer = window.setTimeout(() => setTurn((current) => current + 1), POLL_MS);
    return () => window.clearTimeout(timer);
  }, [settling, loading]);

  return (
    <AgentFrame title={TITLE} intro={INTRO}>
      {loadError && <LoadFailed message={loadError} busy={loading} onRetry={reload} />}
      {data === null ? (
        !loadError && <WaitLine className="agt-quiet" label="Loading" />
      ) : (
        <div className="agt-body">
          <PageBody data={data} loading={loading} onChanged={reload} />
        </div>
      )}
    </AgentFrame>
  );
}

function PageBody({ data, loading, onChanged }: { data: PageData; loading: boolean; onChanged: () => void }) {
  const { overview, computer } = data;
  const { agent } = overview;
  if (!overview.configured) {
    return <p className="sm-none">Agents with their own computer are not switched on here yet.</p>;
  }
  if (overview.level === "off") {
    return (
      <p className="sm-none">
        Your agent is switched off on Concordium, and its computer with it. That is for good.
      </p>
    );
  }
  if (agent === null) {
    return (
      <section className="you-sec">
        <p className="sm-none">You have no agent yet, so there is no computer to show.</p>
        <div className="agt-actions">
          {overview.level === "visitor" ? (
            <Link className="pd-btn pd-btn--primary" href="/dashboard/settings/identity">
              Verify as the owner
            </Link>
          ) : (
            <Link className="pd-btn pd-btn--primary" href="/dashboard/agent">
              Choose a name
            </Link>
          )}
        </div>
      </section>
    );
  }
  // Asked about only for a live agent (loadPage), so here the agent is half made. Nothing finishes it by itself; the
  // overview is where its owner finishes it.
  if (computer === null) {
    return (
      <Seal
        icon={<Bot size={16} />}
        title={agent.name}
        line="Setting up your agent has not finished, so it has no computer yet."
        aside={
          overview.level === "visitor" ? (
            <Link className="pd-btn" href="/dashboard/settings/identity">
              Verify as the owner
            </Link>
          ) : (
            <Link className="pd-btn pd-btn--primary" href="/dashboard/agent">
              Finish setting up
            </Link>
          )
        }
      />
    );
  }
  return <ComputerView answer={computer} level={overview.level} loading={loading} onChanged={onChanged} />;
}

const PHASE: Record<ComputerPhase, { icon: LucideIcon; words: string }> = {
  asleep: { icon: Moon, words: "Asleep" },
  starting: { icon: Sunrise, words: "Starting" },
  awake: { icon: Sun, words: "Awake" },
  stopping: { icon: Sunset, words: "Going to sleep" },
  off: { icon: PowerOff, words: "Switched off" },
};

function phaseSentence(phase: ComputerPhase, computer: ComputerReport): string {
  switch (phase) {
    case "asleep":
      return "It wakes when your agent runs its next command.";
    case "starting":
      return "It is waking up and bringing back its saved files.";
    case "awake":
      if (computer.running_commands === 1) return "One command is running now.";
      if (computer.running_commands > 1) return `${computer.running_commands} commands are running now.`;
      return `It goes to sleep after ${minutesWords(computer.idle_limit_ms)} with nothing to do.`;
    case "stopping":
      return "It is saving its files, then it sleeps. This takes a few seconds.";
    case "off":
      return "It was switched off for good, without a save.";
  }
}

type Acting = "save" | "sleep" | NetworkMode;

/** What the last button press came to, shown beside the buttons it was about. */
interface ActionNote {
  about: Acting;
  text: string;
  failed: boolean;
}

function NoteLine({ note }: { note: ActionNote }) {
  return (
    <p className={note.failed ? "sm-error" : "you-line you-line--ok"} role={note.failed ? "alert" : "status"}>
      {note.text}
    </p>
  );
}

interface ViewProps {
  answer: ComputerAnswer;
  /** The owner's level as the API reads it. */
  level: string;
  loading: boolean;
  onChanged: () => void;
}

function ComputerView({ answer, level, loading, onChanged }: ViewProps) {
  const [acting, setActing] = useState<Acting | null>(null);
  const [note, setNote] = useState<ActionNote | null>(null);
  const busy = acting !== null || loading;

  const { status, sessions } = answer;
  const computer = status.computer;
  const phase = computerPhase(computer);
  const { icon: PhaseIcon, words: phaseWords } = PHASE[phase];
  const phaseIcon = <PhaseIcon size={16} />;
  const agentStopped = status.state === "stopped";

  /** One call, then the page reads the computer again, whatever the answer: it never guesses what changed. */
  async function act(which: Acting, call: () => Promise<string>, failed: string) {
    if (busy) return;
    setActing(which);
    setNote(null);
    try {
      setNote({ about: which, text: await call(), failed: false });
    } catch (cause) {
      console.error(failed, cause);
      setNote({ about: which, text: `${failed} ${messageOf(cause)}`, failed: true });
    } finally {
      setActing(null);
      onChanged();
    }
  }

  const save = () =>
    void act(
      "save",
      async () => {
        const { saved } = await saveComputer();
        return `Saved at ${timeWords(saved.at)}, ${sizeWords(saved.bytes)}.`;
      },
      "Nothing was saved.",
    );

  const sleep = () =>
    void act(
      "sleep",
      async () => {
        const { computer: after } = await sleepComputer();
        return after === "not_running" ? "It was already asleep." : "It is going to sleep.";
      },
      "It was not put to sleep.",
    );

  const chooseMode = (mode: NetworkMode) =>
    void act(
      mode,
      async () => {
        await setNetworkMode(mode);
        return `Internet access is now ${MODE_WORDS[mode].name}.`;
      },
      "Internet access did not change.",
    );

  // Why Save now cannot be pressed, said beside it. The server checks again either way.
  const saveBlocked =
    phase !== "awake"
      ? "Save now works while the computer is awake."
      : agentStopped
        ? "Resume your agent to save now."
        : computer.running_commands > 0
          ? "A command is running. Save when it ends."
          : null;
  const canSleep = computer.running && !computer.stopping && !computer.off;

  return (
    <>
      <section className="you-sec">
        <Seal icon={phaseIcon} title={phaseWords} line={phaseSentence(phase, computer)} />
        {isSettling(phase) && <WaitLine className="agt-quiet" label="Checking again every few seconds" />}
        {agentStopped && (
          <p className="agt-quiet">
            Your agent is stopped, so no command runs.{" "}
            <Link className="text-link" href="/dashboard/agent">
              Resume it
            </Link>{" "}
            to use the computer again.
          </p>
        )}
        <ComputerFacts computer={computer} />
        <div className="agt-actions">
          <button type="button" className="pd-btn" onClick={save} disabled={busy || saveBlocked !== null}>
            {acting === "save" ? "Saving…" : "Save now"}
          </button>
          <button type="button" className="pd-btn" onClick={sleep} disabled={busy || !canSleep}>
            {acting === "sleep" ? "Putting to sleep…" : "Put to sleep"}
          </button>
        </div>
        <p className="you-line">
          {saveBlocked ?? "Save now keeps the work folder as it is now."} Put to sleep saves first. Neither one stops
          your agent: it wakes the computer again with its next command.
        </p>
        {note && !isNetworkMode(note.about) && <NoteLine note={note} />}
      </section>

      <InternetAccess
        current={status.mode}
        level={level}
        agentStopped={agentStopped}
        acting={acting}
        busy={busy}
        note={note && isNetworkMode(note.about) ? note : null}
        onChoose={chooseMode}
      />

      <RecentCommands commands={sessions} />
    </>
  );
}

function ComputerFacts({ computer }: { computer: ComputerReport }) {
  const lastSave = computer.last_save;
  const savedAt = lastSave?.at ?? computer.saved_at;
  const savedBytes = lastSave?.bytes ?? computer.backup?.size ?? null;
  return (
    <ul className="you-rows">
      <li className="you-row">
        <div className="you-row-words">
          <b>Last activity</b>
          <span>{computer.last_activity === null ? "Nothing yet" : timeWords(computer.last_activity)}</span>
        </div>
      </li>
      <li className="you-row">
        <div className="you-row-words">
          <b>Sleeps after</b>
          <span>{minutesWords(computer.idle_limit_ms)} with nothing to do</span>
        </div>
      </li>
      <li className="you-row">
        <div className="you-row-words">
          <b>Last save</b>
          <span>{saveWords(savedAt, savedBytes, computer.has_unsaved_commands)}</span>
        </div>
      </li>
    </ul>
  );
}

function saveWords(savedAt: number | null, bytes: number | null, hasUnsaved: boolean): string {
  if (savedAt === null) return "Not saved yet";
  const when = bytes === null ? timeWords(savedAt) : `${timeWords(savedAt)}, ${sizeWords(bytes)}`;
  return hasUnsaved ? `${when}. Work since then is not saved yet.` : when;
}

const MODE_ICONS: Record<NetworkMode, LucideIcon> = { off: WifiOff, packages: Package, open: Globe };

interface InternetAccessProps {
  current: NetworkMode;
  level: string;
  agentStopped: boolean;
  acting: Acting | null;
  busy: boolean;
  note: ActionNote | null;
  onChoose: (mode: NetworkMode) => void;
}

function InternetAccess({ current, level, agentStopped, acting, busy, note, onChoose }: InternetAccessProps) {
  /** Why a mode cannot be chosen now, or null. Only Open has a condition; the server checks it again. */
  function blockedReason(mode: NetworkMode): ReactNode {
    if (mode !== "open") return null;
    if (level !== "facts") {
      return (
        <>
          Open needs proof that you are an adult. <Link href="/dashboard/settings/identity">Prove it</Link> on
          Verified owner.
        </>
      );
    }
    if (agentStopped) return "Resume your agent to open it up.";
    return null;
  }

  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">Internet access</h2>
        <p className="you-sub">What the computer can reach on the internet. A change applies from its next request.</p>
      </div>
      <ul className="you-rows" aria-label="Internet access">
        {NETWORK_MODES.map((mode) => {
          const Icon = MODE_ICONS[mode];
          const reason = blockedReason(mode);
          return (
            <li key={mode} className="you-row">
              <span className="rule-ico" aria-hidden="true">
                <Icon size={16} />
              </span>
              <div className="you-row-words">
                <b>{MODE_WORDS[mode].name}</b>
                <span>{MODE_WORDS[mode].meaning}</span>
                {reason && <span>{reason}</span>}
              </div>
              {current === mode ? (
                <span className="pd-pill pd-pill--ok">In use</span>
              ) : (
                <button
                  type="button"
                  className="pd-btn"
                  onClick={() => onChoose(mode)}
                  disabled={busy || reason !== null}
                  aria-label={`Use ${MODE_WORDS[mode].name}`}
                >
                  {acting === mode ? "Switching…" : "Use this"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {note && <NoteLine note={note} />}
    </section>
  );
}

const STATUS_PILL: Record<CommandRecord["status"], string> = {
  running: "pd-pill pd-pill--wait",
  done: "pd-pill",
  refused: "pd-pill pd-pill--stop",
  failed: "pd-pill pd-pill--stop",
};

function pillOf(status: string): string {
  return isCommandStatus(status) ? STATUS_PILL[status] : "pd-pill";
}

function RecentCommands({ commands }: { commands: CommandRecord[] }) {
  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">Recent commands</h2>
        <p className="you-sub">
          This list keeps only when each command ran, how long, how it ended and a fingerprint of it, never the command
          or what it printed. Your chats with your agent and your approval requests can still hold both.
          Charged time counts against today&apos;s computer time.
        </p>
      </div>
      {commands.length === 0 ? (
        <p className="sm-none">Your agent has not run a command yet.</p>
      ) : (
        <ul className="agt-list">
          {commands.map((command, index) => (
            <CommandRow key={`${command.started_at}-${command.cmd_sha256}-${index}`} command={command} />
          ))}
        </ul>
      )}
    </section>
  );
}

function CommandRow({ command }: { command: CommandRecord }) {
  const hash = shortHash(command.cmd_sha256);
  return (
    <li className="agt-row">
      <div className="agt-row-text">
        <b>{resultWords(command)}</b>
        <span className="sm-meta">
          <time dateTime={isoWords(command.started_at)}>{timeWords(command.started_at)}</time>
          {command.ms !== null && <span>Ran {elapsedWords(command.ms)}</span>}
          {command.charged_seconds !== null && <span>Charged {durationWords(command.charged_seconds)}</span>}
          {hash && (
            <span className="sm-print" title="The start of the command's SHA-256 fingerprint">
              Fingerprint<code>{hash}</code>
            </span>
          )}
        </span>
      </div>
      <span className={pillOf(command.status)}>{statusWords(command.status)}</span>
    </li>
  );
}
