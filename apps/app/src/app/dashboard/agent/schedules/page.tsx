"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { Bot } from "lucide-react";

import { WaitLine } from "@/components/ui/DotGrid";
import { useDashboard } from "@/contexts/DashboardContext";
import { getAgent, type AgentOverview } from "@/lib/agent-console";
import {
  MAX_TASK_CHARS,
  OUTCOME_WORDS,
  addSchedule,
  checkForm,
  formStart,
  getSchedules,
  isOutcome,
  localZoneName,
  momentWords,
  removeSchedule,
  taskLength,
  whenWords,
  type Schedule,
  type ScheduleForm,
  type ScheduleList,
  type ScheduleWhen,
} from "@/lib/agent-schedules";
import { CHAIN_UI } from "@/lib/chainUi";
import { messageOf } from "@/lib/concordium";
import { AgentFrame, LoadFailed, Seal, SwitchedOff } from "../AgentFrame";

const TITLE = "Schedules";
const INTRO =
  "Tasks your agent does by itself at a time you pick. Each one runs as if you had asked in a new chat, under the " +
  "same rules: whatever would wait for your yes in the chat still waits for it.";

/** /dashboard/agent/schedules: the owner's scheduled tasks, a form to add one, and a way to remove one. */
export default function SchedulesRoute() {
  if (!CHAIN_UI) return <SwitchedOff title={TITLE} />;
  return <SchedulesPage />;
}

interface PageData {
  overview: AgentOverview;
  /** Null when there is no live agent to ask about. */
  list: ScheduleList | null;
}

/** The agent first, then its schedules, asked about only for a live agent, as the computer page does. */
async function loadPage(): Promise<PageData> {
  const overview = await getAgent();
  const { agent } = overview;
  const live = overview.configured && overview.level !== "off" && agent !== null && agent.state !== "creating";
  return { overview, list: live ? await getSchedules() : null };
}

function SchedulesPage() {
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
        console.error("Loading your agent's schedules failed", cause);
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
  const { overview, list } = data;
  const { agent } = overview;
  if (!overview.configured) {
    return <p className="sm-none">Agents with their own computer are not switched on here yet.</p>;
  }
  if (overview.level === "off") {
    return <p className="sm-none">Your agent is switched off on Concordium, so it runs no scheduled tasks. That is for good.</p>;
  }
  if (agent === null) {
    return (
      <section className="you-sec">
        <p className="sm-none">You have no agent yet, so there is nothing to schedule.</p>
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
  if (list === null) {
    return (
      <Seal
        icon={<Bot size={16} />}
        title={agent.name}
        line="Setting up your agent has not finished, so it cannot take scheduled tasks yet."
        aside={
          <Link className="pd-btn pd-btn--primary" href="/dashboard/agent">
            Finish setting up
          </Link>
        }
      />
    );
  }
  const verified = overview.level === "verified" || overview.level === "facts";
  return (
    <>
      {agent.stopped && (
        <p className="agt-quiet">
          Your agent is stopped, so no scheduled task runs and no new one can be added.{" "}
          <Link className="text-link" href="/dashboard/agent">
            Resume it
          </Link>{" "}
          first.
        </p>
      )}
      {!verified && (
        <p className="agt-quiet">
          Scheduled tasks need a verified owner.{" "}
          <Link className="text-link" href="/dashboard/settings/identity">
            Verify as the owner
          </Link>{" "}
          to add one or to have one run.
        </p>
      )}
      <TaskList list={list} loading={loading} onChanged={onChanged} />
      <AddTask
        full={list.schedules.length >= list.limit}
        limit={list.limit}
        blocked={agent.stopped || !verified}
        loading={loading}
        onAdded={onChanged}
      />
    </>
  );
}

/** The line that says which clock the page's times are on. */
function LocalTimeLine() {
  const zone = localZoneName();
  return (
    <p className="you-sub">
      Times are shown in your local time{zone ? ` (${zone})` : ""}. A daily time is kept in UTC, so where the clocks
      change for summer it moves by an hour with them.
    </p>
  );
}

function TaskList({ list, loading, onChanged }: { list: ScheduleList; loading: boolean; onChanged: () => void }) {
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function remove(id: string) {
    if (removing !== null || loading) return;
    setRemoving(id);
    setError(null);
    try {
      await removeSchedule(id);
    } catch (cause) {
      console.error("Removing a scheduled task failed", cause);
      setError(`Nothing was removed. ${messageOf(cause)}`);
    } finally {
      setRemoving(null);
      onChanged();
    }
  }

  const { schedules, limit } = list;
  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">Scheduled tasks</h2>
        <p className="you-sub">
          {schedules.length} of {limit}. Each run is a chat of its own: find it under Chat history on Today. The answer
          also goes to Telegram if you linked it, and your receipts show each run.
        </p>
        <LocalTimeLine />
      </div>
      {schedules.length === 0 ? (
        <p className="sm-none">Nothing is scheduled yet.</p>
      ) : (
        <ul className="agt-list">
          {schedules.map((schedule) => (
            <TaskRow
              key={schedule.id}
              schedule={schedule}
              removing={removing === schedule.id}
              disabled={removing !== null || loading}
              onRemove={() => void remove(schedule.id)}
            />
          ))}
        </ul>
      )}
      {error && (
        <p className="sm-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

interface TaskRowProps {
  schedule: Schedule;
  removing: boolean;
  disabled: boolean;
  onRemove: () => void;
}

function TaskRow({ schedule, removing, disabled, onRemove }: TaskRowProps) {
  const outcome = isOutcome(schedule.last_outcome) ? OUTCOME_WORDS[schedule.last_outcome] : null;
  return (
    <li className="agt-row">
      <div className="agt-row-text">
        <b>{schedule.task}</b>
        <span className="sm-meta">
          <span>{whenWords(schedule.when)}</span>
          <span>{schedule.next_run_at === null ? "Will not run again" : `Next ${momentWords(schedule.next_run_at)}`}</span>
          {schedule.last_run_at !== null && <span>Last due {momentWords(schedule.last_run_at)}</span>}
        </span>
      </div>
      {outcome && <span className={outcome.pill}>{outcome.words}</span>}
      <button type="button" className="pd-btn you-btn-danger" onClick={onRemove} disabled={disabled}>
        {removing ? "Removing…" : "Remove"}
      </button>
    </li>
  );
}

const KINDS: readonly { value: ScheduleWhen["kind"]; label: string }[] = [
  { value: "once", label: "Once" },
  { value: "daily", label: "Every day" },
];

interface AddTaskProps {
  full: boolean;
  limit: number;
  /** Stopped, or not a verified owner: the page says why above. */
  blocked: boolean;
  loading: boolean;
  onAdded: () => void;
}

function AddTask({ full, limit, blocked, loading, onAdded }: AddTaskProps) {
  const [form, setForm] = useState<ScheduleForm>(() => ({ task: "", kind: "once", ...formStart() }));
  const [touched, setTouched] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);

  const closed = full || blocked;
  const disabled = closed || adding || loading;
  const length = taskLength(form.task);

  function change(patch: Partial<ScheduleForm>) {
    setForm((current) => ({ ...current, ...patch }));
    setAdded(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTouched(true);
    if (disabled) return;
    const checked = checkForm(form, Date.now());
    if (!checked.ok) {
      setError(checked.problem);
      return;
    }
    setAdding(true);
    setError(null);
    try {
      const { schedule } = await addSchedule(checked.task, checked.when);
      setAdded(`Added. ${whenWords(schedule.when)}.`);
      setForm((current) => ({ ...current, task: "" }));
      setTouched(false);
    } catch (cause) {
      console.error("Adding a scheduled task failed", cause);
      setError(`Nothing was added. ${messageOf(cause)}`);
    } finally {
      setAdding(false);
      onAdded();
    }
  }

  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">Add a task</h2>
        <p className="you-sub">
          {full
            ? `Your agent holds ${limit} scheduled tasks, the most it can. Remove one to add another.`
            : "Say what your agent should do, as you would in the chat, and when."}
        </p>
      </div>
      <form className="agt-form" onSubmit={(event) => void submit(event)} noValidate>
        <label className="you-field">
          <span className="you-label">Task</span>
          <textarea
            className="you-textarea"
            value={form.task}
            onChange={(event) => change({ task: event.target.value })}
            placeholder="Every morning, tell me what is on my calendar and anything that needs a reply."
            maxLength={MAX_TASK_CHARS * 2}
            aria-describedby="schedule-task-count"
            aria-invalid={length > MAX_TASK_CHARS}
            disabled={disabled}
            required
          />
          <span id="schedule-task-count" className="you-field-foot">
            <span>{touched && form.task.trim() === "" ? "Write what your agent should do." : " "}</span>
            <span>
              {length} / {MAX_TASK_CHARS}
            </span>
          </span>
        </label>
        <div className="pd-seg" role="group" aria-label="How often">
          {KINDS.map((kind) => (
            <button
              key={kind.value}
              type="button"
              className={form.kind === kind.value ? "is-on" : undefined}
              aria-pressed={form.kind === kind.value}
              onClick={() => change({ kind: kind.value })}
              disabled={disabled}
            >
              {kind.label}
            </button>
          ))}
        </div>
        {form.kind === "once" && (
          <label className="you-field">
            <span className="you-label">Date</span>
            <input
              className="agt-input"
              type="date"
              value={form.date}
              onChange={(event) => change({ date: event.target.value })}
              disabled={disabled}
              required
            />
          </label>
        )}
        <label className="you-field">
          <span className="you-label">{form.kind === "once" ? "Time" : "Time of day"}</span>
          <input
            className="agt-input"
            type="time"
            value={form.time}
            onChange={(event) => change({ time: event.target.value })}
            disabled={disabled}
            required
          />
        </label>
        <p className="you-line">In your local time{localZoneName() ? `, ${localZoneName()}` : ""}.</p>
        <div className="agt-actions">
          <button type="submit" className="pd-btn pd-btn--primary" disabled={disabled}>
            {adding ? "Adding…" : "Add task"}
          </button>
        </div>
        {error && (
          <p className="sm-error" role="alert">
            {error}
          </p>
        )}
        {added && (
          <p className="you-line you-line--ok" role="status">
            {added}
          </p>
        )}
      </form>
    </section>
  );
}
