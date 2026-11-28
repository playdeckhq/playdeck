"use client";

import { useEffect, useRef, useState } from "react";
import { Send } from "lucide-react";
import { PageWait, WaitLine } from "@/components/ui/DotGrid";

import { useDashboard } from "@/contexts/DashboardContext";
import { ApiError, getTelegramLinkCode } from "@/lib/api";
import {
  BRIEF_KINDS,
  type BriefKind,
  type BriefSchedule,
  type BriefSettings,
  type NightWindow,
  getBriefSettings,
  getNight,
  saveBriefSchedule,
  saveNight,
  sendBriefNow,
} from "@/lib/briefs";
import { messageOf } from "@/lib/concordium";

// The username of the Telegram bot this server runs, the same one the vault page links to. Empty until one is
// set up. The pattern drops a leading @, so the name can be pasted the way Telegram shows it.
const TELEGRAM_BOT = (process.env.NEXT_PUBLIC_TELEGRAM_BOT ?? "").trim().replace(/^@/, "");

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

const KIND_WORDS: Record<BriefKind, { title: string; body: string }> = {
  morning: {
    title: "Morning brief",
    body: "Your calendar for the day, what your replica remembers about the people you are meeting, and what is waiting for you.",
  },
  nudges: {
    title: "Midday nudges",
    body: "Things that are waiting on you, such as approvals and to-dos.",
  },
  evening: {
    title: "Evening recap",
    body: "A look back at the day and what is coming up tomorrow.",
  },
};

const HOUR_FORMAT = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** An hour of the day as the owner's own clock writes it, such as "8:00 AM" or "08:00". */
function hourWords(hour: number): string {
  return HOUR_FORMAT.format(new Date(2000, 0, 1, hour));
}

function scheduleOf(settings: BriefSettings): BriefSchedule {
  return { paused: settings.paused, morning: settings.morning, nudges: settings.nudges, evening: settings.evening };
}

type Note = { tone: "ok" | "fail"; text: string };

/** /dashboard/settings/briefs: when the persona writes to its owner on Telegram without being asked. */
export default function BriefsPage() {
  const { user } = useDashboard();
  const userId = user?.id;

  const [settings, setSettings] = useState<BriefSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Each press of "Try again" or "Check again" is a new turn of the load below.
  const [turn, setTurn] = useState(0);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  const [linkStarted, setLinkStarted] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendNote, setSendNote] = useState<Note | null>(null);
  // Changes are saved as they are made. Only the answer to the newest save is shown, so a slow answer to an
  // older one cannot put back a switch the owner has flipped since.
  const latestSave = useRef(0);
  // What the server last confirmed, put back on screen when a save fails.
  const confirmed = useRef<BriefSettings | null>(null);
  // The night window loads and saves on its own, so a failure there never hides the schedule.
  const [night, setNight] = useState<NightWindow | null>(null);
  const [nightError, setNightError] = useState<string | null>(null);
  const [nightNote, setNightNote] = useState<string | null>(null);
  const latestNightSave = useRef(0);
  const confirmedNight = useRef<NightWindow | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    getBriefSettings()
      .then((loaded) => {
        if (cancelled) return;
        confirmed.current = loaded;
        setSettings(loaded);
        setLoadError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading the schedule of briefs failed", cause);
        setLoadError(messageOf(cause));
      });
    getNight()
      .then((loaded) => {
        if (cancelled) return;
        confirmedNight.current = loaded;
        setNight(loaded);
        setNightError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("Loading the night window failed", cause);
        setNightError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [userId, turn]);

  const change = async (next: BriefSchedule) => {
    if (!settings) return;
    const save = ++latestSave.current;
    setSettings({ ...settings, ...next });
    setSaveNote(null);
    try {
      const saved = await saveBriefSchedule(next);
      confirmed.current = saved;
      if (save === latestSave.current) setSettings(saved);
    } catch (cause) {
      console.error("Saving the schedule of briefs failed", cause);
      if (save !== latestSave.current) return;
      if (confirmed.current) setSettings(confirmed.current);
      setSaveNote(`Your change did not save. ${messageOf(cause)}`);
    }
  };

  const changeKind = (kind: BriefKind, slot: Partial<BriefSchedule[BriefKind]>) => {
    if (!settings) return;
    const schedule = scheduleOf(settings);
    void change({ ...schedule, [kind]: { ...schedule[kind], ...slot } });
  };

  const changeNight = async (patch: Partial<NightWindow>) => {
    if (!night) return;
    const next = { ...night, ...patch };
    // Counted even when not sent, so an older save answering late cannot replace what the owner now sees.
    const save = ++latestNightSave.current;
    setNight(next);
    if (next.start === next.end) {
      setNightNote("The night has to start and end at different hours. This change is not saved.");
      return;
    }
    setNightNote(null);
    try {
      const saved = await saveNight(next);
      confirmedNight.current = saved;
      if (save === latestNightSave.current) setNight(saved);
    } catch (cause) {
      console.error("Saving the night window failed", cause);
      if (save !== latestNightSave.current) return;
      if (confirmedNight.current) setNight(confirmedNight.current);
      setNightNote(`Your change did not save. ${messageOf(cause)}`);
    }
  };

  const linkTelegram = async () => {
    if (!TELEGRAM_BOT) return;
    // Opened before the code arrives: a window opened after an await is treated as a pop-up and blocked.
    const tab = window.open("", "_blank");
    setLinking(true);
    try {
      const code = await getTelegramLinkCode();
      const link = `https://t.me/${TELEGRAM_BOT}?start=${encodeURIComponent(code)}`;
      if (tab) tab.location.href = link;
      else window.location.href = link;
      setLinkStarted(true);
    } catch (cause) {
      tab?.close();
      console.error("Starting the Telegram link failed", cause);
      setSendNote({ tone: "fail", text: `Telegram could not be linked. ${messageOf(cause)}` });
    } finally {
      setLinking(false);
    }
  };

  const sendNow = async () => {
    setSending(true);
    setSendNote(null);
    try {
      await sendBriefNow();
      setSendNote({ tone: "ok", text: "Sent. Look in your chat with Playdeck on Telegram." });
    } catch (cause) {
      console.error("Sending a brief now failed", cause);
      // 409: Telegram was unlinked since the page loaded. Read the page again so it offers the link.
      if (cause instanceof ApiError && cause.status === 409) setTurn((t) => t + 1);
      setSendNote({ tone: "fail", text: messageOf(cause) });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="settings-main brf-page">
      <div className="settings-header">
        <h1 className="display-s">Briefs</h1>
        <p className="body secondary">
          Your replica writes to you on Telegram at the hours you pick. Each one comes once a day, and you can
          switch any of them off.
        </p>
      </div>

      {settings === null && loadError === null ? (
        <PageWait label="Loading your briefs" />
      ) : settings === null ? (
        <div className="brf-alert" role="alert">
          <span>Your briefs did not load. {loadError}</span>
          <button type="button" className="pd-btn" onClick={() => setTurn((t) => t + 1)}>
            Try again
          </button>
        </div>
      ) : (
        <>
          <section className="brf-sec" aria-labelledby="brf-telegram">
            <h2 className="brf-h" id="brf-telegram">
              Where they go
            </h2>
            <div className="brf-rows">
              <div className="brf-row">
                <div className="brf-words">
                  <b>{settings.telegram_linked ? "Telegram is linked" : "Telegram is not linked"}</b>
                  <span>
                    {settings.telegram_linked
                      ? "Briefs arrive in your chat with Playdeck."
                      : linkStarted
                        ? "Press Start in Telegram, then come back and check again."
                        : TELEGRAM_BOT
                          ? "Link Telegram so your replica has somewhere to send your briefs."
                          : "Telegram is not set up on this server yet, so there is nowhere to send briefs."}
                  </span>
                </div>
                {!settings.telegram_linked && TELEGRAM_BOT && (
                  <div className="brf-actions">
                    {linkStarted && (
                      <button type="button" className="pd-btn" onClick={() => setTurn((t) => t + 1)}>
                        Check again
                      </button>
                    )}
                    <button
                      type="button"
                      className="pd-btn pd-btn--primary"
                      onClick={() => void linkTelegram()}
                      disabled={linking}
                    >
                      {linking ? "Opening Telegram…" : "Link Telegram"}
                    </button>
                  </div>
                )}
                {settings.telegram_linked && (
                  <button
                    type="button"
                    className="pd-btn"
                    onClick={() => void sendNow()}
                    disabled={sending}
                  >
                    <Send size={14} aria-hidden="true" />
                    {sending ? "Sending…" : "Send me one now"}
                  </button>
                )}
              </div>
            </div>
            {sendNote && (
              <p className={`brf-line brf-line--${sendNote.tone}`} role={sendNote.tone === "fail" ? "alert" : "status"}>
                {sendNote.text}
              </p>
            )}
          </section>

          <section className="brf-sec" aria-labelledby="brf-when">
            <h2 className="brf-h" id="brf-when">
              When
            </h2>
            <p className="brf-sub">
              {settings.time_zone
                ? `Times are in ${settings.time_zone}, the time zone your replica keeps for you.`
                : "Your replica learns your time zone the next time you chat with it here. No brief is sent before then."}
            </p>
            <ul className="brf-rows">
              <li className="brf-row">
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.paused}
                  className="brf-switch"
                  onClick={() => void change({ ...scheduleOf(settings), paused: !settings.paused })}
                >
                  <span className="brf-words">
                    <b>Pause all briefs</b>
                    <span>Nothing is sent until you switch this off. Your hours are kept.</span>
                  </span>
                  <SwitchTrack on={settings.paused} />
                </button>
              </li>
              {BRIEF_KINDS.map((kind) => {
                const slot = settings[kind];
                const selectId = `brf-hour-${kind}`;
                return (
                  <li key={kind} className={`brf-row${settings.paused ? " is-paused" : ""}`}>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={slot.on}
                      className="brf-switch"
                      onClick={() => changeKind(kind, { on: !slot.on })}
                      disabled={settings.paused}
                    >
                      <span className="brf-words">
                        <b>{KIND_WORDS[kind].title}</b>
                        <span>{KIND_WORDS[kind].body}</span>
                      </span>
                      <SwitchTrack on={slot.on} />
                    </button>
                    <label className="brf-hour" htmlFor={selectId}>
                      <span className="sr-only">Hour for the {KIND_WORDS[kind].title.toLowerCase()}</span>
                      <select
                        id={selectId}
                        value={slot.hour}
                        onChange={(event) => changeKind(kind, { hour: Number(event.target.value) })}
                        disabled={settings.paused || !slot.on}
                      >
                        {HOURS.map((hour) => (
                          <option key={hour} value={hour}>
                            {hourWords(hour)}
                          </option>
                        ))}
                      </select>
                    </label>
                  </li>
                );
              })}
            </ul>
            {saveNote && (
              <p className="brf-line brf-line--fail" role="alert">
                {saveNote}
              </p>
            )}
          </section>

          <section className="brf-sec" aria-labelledby="brf-night">
            <h2 className="brf-h" id="brf-night">
              Overnight work
            </h2>
            <p className="brf-sub">
              While you sleep, your replica drafts replies in your Gmail Drafts and prepares notes for the next
              day&apos;s meetings. It never sends, books or pays for anything.
            </p>
            {night === null && nightError === null ? (
              <WaitLine className="pd-empty" label="Loading overnight work" />
            ) : night === null ? (
              <div className="brf-alert" role="alert">
                <span>Overnight work did not load. {nightError}</span>
                <button type="button" className="pd-btn" onClick={() => setTurn((t) => t + 1)}>
                  Try again
                </button>
              </div>
            ) : (
              <>
                <ul className="brf-rows">
                  <li className={`brf-row${settings.paused ? " is-paused" : ""}`}>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={night.on}
                      className="brf-switch"
                      onClick={() => void changeNight({ on: !night.on })}
                      disabled={settings.paused}
                    >
                      <span className="brf-words">
                        <b>Work overnight</b>
                        <span>
                          {settings.paused
                            ? "Paused with your briefs."
                            : "What it prepared opens your next morning brief."}
                        </span>
                      </span>
                      <SwitchTrack on={night.on} />
                    </button>
                    <div className="bn-hours">
                      <label className="brf-hour" htmlFor="bn-start">
                        <span className="bn-word">From</span>
                        <select
                          id="bn-start"
                          value={night.start}
                          onChange={(event) => void changeNight({ start: Number(event.target.value) })}
                          disabled={settings.paused || !night.on}
                        >
                          {HOURS.map((hour) => (
                            <option key={hour} value={hour}>
                              {hourWords(hour)}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="brf-hour" htmlFor="bn-end">
                        <span className="bn-word">until</span>
                        <select
                          id="bn-end"
                          value={night.end}
                          onChange={(event) => void changeNight({ end: Number(event.target.value) })}
                          disabled={settings.paused || !night.on}
                        >
                          {HOURS.map((hour) => (
                            <option key={hour} value={hour}>
                              {hourWords(hour)}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                  </li>
                </ul>
                {night.on && !settings.paused && !settings.morning.on && (
                  <p className="brf-line">
                    Your morning brief is off, so the overnight report waits in your receipts instead.
                  </p>
                )}
                {nightNote && (
                  <p className="brf-line brf-line--fail" role="alert">
                    {nightNote}
                  </p>
                )}
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function SwitchTrack({ on }: { on: boolean }) {
  return (
    <span className={on ? "brf-track is-on" : "brf-track"} aria-hidden="true">
      <span />
    </span>
  );
}
