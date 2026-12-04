"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Bot } from "lucide-react";

import { WaitLine } from "@/components/ui/DotGrid";
import { useDashboard } from "@/contexts/DashboardContext";
import { getAgent, type AgentOverview } from "@/lib/agent-console";
import {
  botChatLink,
  getChannels,
  isDiscordInstallLink,
  isNewbotLink,
  isSlackAuthorizeLink,
  momentWords,
  startSlackLink,
  startTelegramLink,
  unlinkSlack,
  unlinkTelegram,
  type AgentChannels,
  type DiscordChannel,
  type SlackChannel,
  type SlackLink,
  type TelegramChannel,
  type TelegramLink,
} from "@/lib/agent-channels";
import { CHAIN_UI } from "@/lib/chainUi";
import { messageOf } from "@/lib/concordium";
import { AgentFrame, LoadFailed, Seal, SwitchedOff } from "../AgentFrame";

const TITLE = "Channels";
const INTRO =
  "Places people can reach your agent outside this app: its own Telegram bot, the /ask command in Discord servers " +
  "that added the Playdeck app, and one Slack workspace you add it to.";

// The username of the Telegram bot this server runs, the one the Vault page connects. Empty until one is set up.
// The pattern drops a leading @, so the name can be pasted the way Telegram shows it.
const SHARED_BOT = (process.env.NEXT_PUBLIC_TELEGRAM_BOT ?? "").trim().replace(/^@/, "");

/** /dashboard/agent/channels: the agent's own Telegram bot, how people ask it on Discord, and its Slack workspace. */
export default function ChannelsRoute() {
  if (!CHAIN_UI) return <SwitchedOff title={TITLE} />;
  return <ChannelsPage />;
}

interface PageData {
  overview: AgentOverview;
  /** Null when there is no live agent to ask about. */
  channels: AgentChannels | null;
}

/** The agent first, then its channels, asked about only for a live agent, as the schedules page does. */
async function loadPage(): Promise<PageData> {
  const overview = await getAgent();
  const { agent } = overview;
  const live = overview.configured && overview.level !== "off" && agent !== null && agent.state !== "creating";
  return { overview, channels: live ? await getChannels() : null };
}

function ChannelsPage() {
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
        console.error("Loading your agent's channels failed", cause);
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
  const { overview, channels } = data;
  const { agent } = overview;
  if (!overview.configured) {
    return <p className="sm-none">Agents with their own computer are not switched on here yet.</p>;
  }
  if (overview.level === "off") {
    return <p className="sm-none">Your agent is switched off for good, so it has no channels.</p>;
  }
  if (agent === null) {
    return (
      <section className="you-sec">
        <p className="sm-none">You have no agent yet, so there is nothing to give a channel.</p>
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
  if (channels === null) {
    return (
      <Seal
        icon={<Bot size={16} />}
        title={agent.name}
        line="Setting up your agent has not finished, so it cannot have a channel yet."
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
      <TelegramCard
        name={channels.name}
        telegram={channels.telegram}
        ownerConnected={channels.owner_telegram_connected}
        verified={verified}
        stopped={agent.stopped}
        loading={loading}
        onChanged={onChanged}
      />
      <DiscordCard name={channels.name} discord={channels.discord ?? null} verified={verified} stopped={agent.stopped} />
      <SlackCard
        slack={channels.slack ?? null}
        verified={verified}
        stopped={agent.stopped}
        loading={loading}
        onChanged={onChanged}
      />
    </>
  );
}

/** Why the agent takes no questions on Discord or Slack just now, or null when it does. */
function notAnsweringYet(verified: boolean, stopped: boolean): string | null {
  if (!verified) return "Your agent answers there once you are a verified owner.";
  if (stopped) return "Your agent is stopped, so it answers nothing there until you resume it.";
  return null;
}

/** What the agent answers on Discord and Slack. Every line is what the server does today (channel_events.py). */
function PublicAnswersOnly({ place }: { place: string }) {
  return (
    <ul className="agt-list">
      <li className="agt-row">
        <div className="agt-row-text">
          <b>Everyone, you too</b>
          <span className="sm-meta">
            Everyone in {place}, you included, gets answers only from what you share on your public card, until you
            can link your own account there. Nothing anyone writes can make your agent do anything.
          </span>
        </div>
      </li>
      <li className="agt-row">
        <div className="agt-row-text">
          <b>Your yes</b>
          <span className="sm-meta">Nothing written there can give your yes to anything. That stays here in the app.</span>
        </div>
      </li>
    </ul>
  );
}

function DiscordCard({
  name,
  discord,
  verified,
  stopped,
}: {
  name: string;
  discord: DiscordChannel | null;
  verified: boolean;
  stopped: boolean;
}) {
  const installUrl = discord?.install_url ?? null;
  const install = installUrl !== null && isDiscordInstallLink(installUrl) ? installUrl : null;
  const waiting = notAnsweringYet(verified, stopped);
  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">Discord</h2>
        <p className="you-sub">
          Anyone in a Discord server that added the Playdeck app can ask your agent a question. The answer shows where
          they asked, so everyone there can read it.
        </p>
      </div>
      {discord === null || !discord.available ? (
        <p className="sm-none">Discord for agents is not switched on here yet.</p>
      ) : (
        <>
          <ul className="agt-list">
            <li className="agt-row">
              <div className="agt-row-text">
                <b>
                  {discord.command ?? "/ask"} agent:{name} question:...
                </b>
                <span className="sm-meta">What people type in a server that has the app.</span>
              </div>
            </li>
          </ul>
          <PublicAnswersOnly place="a Discord server" />
          {waiting && <p className="agt-quiet">{waiting}</p>}
          {install && (
            <div className="agt-actions">
              <a className="pd-btn pd-btn--primary" href={install} target="_blank" rel="noopener noreferrer">
                Add the app to a server
              </a>
            </div>
          )}
        </>
      )}
    </section>
  );
}

interface SlackCardProps {
  slack: SlackChannel | null;
  verified: boolean;
  stopped: boolean;
  loading: boolean;
  onChanged: () => void;
}

function SlackCard(props: SlackCardProps) {
  const { slack } = props;
  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">Slack</h2>
        <p className="you-sub">
          Add your agent to one Slack workspace. People there can mention the Playdeck app in a channel it is in, or
          write to it directly, and the answer comes in the same thread.
        </p>
      </div>
      {slack === null || !slack.available ? (
        <p className="sm-none">Slack for agents is not switched on here yet.</p>
      ) : slack.linked ? (
        <LinkedWorkspace
          slack={slack}
          verified={props.verified}
          stopped={props.stopped}
          loading={props.loading}
          onChanged={props.onChanged}
        />
      ) : (
        <AddToSlack {...props} slack={slack} />
      )}
    </section>
  );
}

function LinkedWorkspace({
  slack,
  verified,
  stopped,
  loading,
  onChanged,
}: {
  slack: SlackChannel;
  verified: boolean;
  stopped: boolean;
  loading: boolean;
  onChanged: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const team = slack.team_name ?? "your workspace";
  const waiting = notAnsweringYet(verified, stopped);

  async function remove() {
    if (busy || loading) return;
    setBusy(true);
    setError(null);
    try {
      await unlinkSlack();
      setConfirming(false);
    } catch (cause) {
      console.error("Removing your agent from Slack failed", cause);
      setError(`Nothing was removed. ${messageOf(cause)}`);
    } finally {
      setBusy(false);
      onChanged();
    }
  }

  return (
    <>
      <ul className="agt-list">
        <li className="agt-row">
          <div className="agt-row-text">
            <b>{team}</b>
            <span className="sm-meta">
              <span className="pd-pill pd-pill--ok">Linked</span>
              {slack.linked_at !== null && <span>Since {momentWords(slack.linked_at)}</span>}
            </span>
          </div>
        </li>
      </ul>
      <PublicAnswersOnly place={team} />
      {waiting && <p className="agt-quiet">{waiting}</p>}
      <div className="agt-actions">
        {confirming ? (
          <>
            <button type="button" className="pd-btn you-btn-danger" onClick={() => void remove()} disabled={busy || loading}>
              {busy ? "Removing" : "Yes, remove it"}
            </button>
            <button type="button" className="pd-btn" onClick={() => setConfirming(false)} disabled={busy}>
              Keep it
            </button>
          </>
        ) : (
          <button type="button" className="pd-btn you-btn-danger" onClick={() => setConfirming(true)} disabled={loading}>
            Remove
          </button>
        )}
      </div>
      {confirming && (
        <p className="you-line">
          Your agent stops answering in {team} at once, and its access there is revoked. A workspace admin can also
          remove the app from the workspace in Slack.
        </p>
      )}
      {error && (
        <p className="sm-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function AddToSlack({ slack, verified, stopped, loading, onChanged }: SlackCardProps & { slack: SlackChannel }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<SlackLink | null>(null);

  async function getLink() {
    if (busy || loading) return;
    setBusy(true);
    setError(null);
    try {
      const made = await startSlackLink();
      if (!isSlackAuthorizeLink(made.link)) throw new Error("The link that came back is not a Slack link.");
      setLink(made);
    } catch (cause) {
      console.error("Starting a Slack link failed", cause);
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!verified) {
    return (
      <p className="agt-quiet">
        Adding your agent to Slack needs a verified owner.{" "}
        <Link className="text-link" href="/dashboard/settings/identity">
          Verify as the owner
        </Link>{" "}
        first.
      </p>
    );
  }
  if (stopped) {
    return (
      <p className="agt-quiet">
        Your agent is stopped, so it cannot be added to Slack now.{" "}
        <Link className="text-link" href="/dashboard/agent">
          Resume it
        </Link>{" "}
        first.
      </p>
    );
  }

  const openUntil = link?.expires_at ?? slack.pending_expires_at;
  return (
    <>
      <p className="you-line">
        Slack opens and asks you to pick a workspace and allow the app. A workspace can have only one agent. Once you
        allow it, this page shows the workspace.
      </p>
      <PublicAnswersOnly place="the workspace" />
      <div className="agt-actions">
        {link ? (
          <>
            <a className="pd-btn pd-btn--primary" href={link.link} target="_blank" rel="noopener noreferrer">
              Open Slack
            </a>
            <button type="button" className="pd-btn" onClick={onChanged} disabled={loading}>
              {loading ? "Checking" : "I added it"}
            </button>
          </>
        ) : (
          <button type="button" className="pd-btn pd-btn--primary" onClick={() => void getLink()} disabled={busy || loading}>
            {busy ? "Getting the link" : openUntil !== null ? "Get a new link" : "Add to Slack"}
          </button>
        )}
      </div>
      {openUntil !== null && (
        <p className="you-sub">
          {link ? "This link" : "The link you opened before"} works once, until {momentWords(openUntil)}.
        </p>
      )}
      {error && (
        <p className="sm-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

interface TelegramCardProps {
  name: string;
  telegram: TelegramChannel;
  ownerConnected: boolean;
  verified: boolean;
  stopped: boolean;
  loading: boolean;
  onChanged: () => void;
}

function TelegramCard(props: TelegramCardProps) {
  const { telegram } = props;
  return (
    <section className="you-sec">
      <div>
        <h2 className="you-h">Telegram</h2>
        <p className="you-sub">
          A Telegram bot of its own, so people can write to your agent there. Telegram makes the bot; you confirm it
          from your own Telegram account.
        </p>
      </div>
      {!telegram.available ? (
        <p className="sm-none">Telegram bots for agents are not switched on here yet.</p>
      ) : telegram.linked && telegram.bot_username !== null ? (
        <LinkedBot username={telegram.bot_username} linkedAt={telegram.linked_at} loading={props.loading} onChanged={props.onChanged} />
      ) : (
        <MakeBot {...props} />
      )}
    </section>
  );
}

/** What the bot does for whom. Every line is what the server does today (services/api/api/channel_events.py). */
function HowItAnswers({ username }: { username: string | null }) {
  const bot = username ? `@${username}` : "the bot";
  return (
    <ul className="agt-list">
      <li className="agt-row">
        <div className="agt-row-text">
          <b>You</b>
          <span className="sm-meta">
            When you write to {bot} yourself, from the Telegram account you connected, your agent works for you as it
            does in the chat here.
          </span>
        </div>
      </li>
      <li className="agt-row">
        <div className="agt-row-text">
          <b>Everyone else</b>
          <span className="sm-meta">
            Anyone else, other bots too, gets answers only from what you share on your public card. Nothing they write
            can make your agent do anything. In a group, it answers you that way too, since others read the reply.
          </span>
        </div>
      </li>
      <li className="agt-row">
        <div className="agt-row-text">
          <b>Your yes</b>
          <span className="sm-meta">
            Anything that needs your yes still waits for it here in the app
            {SHARED_BOT ? `, or on the buttons in your own chat with @${SHARED_BOT}` : ""}. Nothing written to {bot}{" "}
            can give it.
          </span>
        </div>
      </li>
    </ul>
  );
}

function LinkedBot({
  username,
  linkedAt,
  loading,
  onChanged,
}: {
  username: string;
  linkedAt: number | null;
  loading: boolean;
  onChanged: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chat = botChatLink(username);

  async function unlink() {
    if (busy || loading) return;
    setBusy(true);
    setError(null);
    try {
      await unlinkTelegram();
      setConfirming(false);
    } catch (cause) {
      console.error("Unlinking your agent's Telegram bot failed", cause);
      setError(`Nothing was unlinked. ${messageOf(cause)}`);
    } finally {
      setBusy(false);
      onChanged();
    }
  }

  return (
    <>
      <ul className="agt-list">
        <li className="agt-row">
          <div className="agt-row-text">
            <b>@{username}</b>
            <span className="sm-meta">
              <span className="pd-pill pd-pill--ok">Linked</span>
              {linkedAt !== null && <span>Since {momentWords(linkedAt)}</span>}
              {chat && (
                <a className="text-link" href={chat} target="_blank" rel="noopener noreferrer">
                  Open in Telegram
                </a>
              )}
            </span>
          </div>
        </li>
      </ul>
      <HowItAnswers username={username} />
      <div className="agt-actions">
        {confirming ? (
          <>
            <button type="button" className="pd-btn you-btn-danger" onClick={() => void unlink()} disabled={busy || loading}>
              {busy ? "Unlinking" : `Yes, unlink @${username}`}
            </button>
            <button type="button" className="pd-btn" onClick={() => setConfirming(false)} disabled={busy}>
              Keep it
            </button>
          </>
        ) : (
          <button type="button" className="pd-btn you-btn-danger" onClick={() => setConfirming(true)} disabled={loading}>
            Unlink
          </button>
        )}
      </div>
      {confirming && (
        <p className="you-line">
          Your agent stops answering on @{username} at once and forgets how to reach it. The bot stays yours in
          Telegram, where you can delete it.
        </p>
      )}
      {error && (
        <p className="sm-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function MakeBot({ name, telegram, ownerConnected, verified, stopped, loading, onChanged }: TelegramCardProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<TelegramLink | null>(null);

  async function getLink() {
    if (busy || loading) return;
    setBusy(true);
    setError(null);
    try {
      const made = await startTelegramLink();
      if (!isNewbotLink(made.link)) throw new Error("The link that came back is not a Telegram link.");
      setLink(made);
    } catch (cause) {
      console.error("Starting a Telegram link failed", cause);
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!verified) {
    return (
      <p className="agt-quiet">
        A Telegram bot for your agent needs a verified owner.{" "}
        <Link className="text-link" href="/dashboard/settings/identity">
          Verify as the owner
        </Link>{" "}
        first.
      </p>
    );
  }
  if (!ownerConnected) {
    return (
      <>
        <p className="agt-quiet">
          Connect your own Telegram first. Only that Telegram account can make your agent&apos;s bot, and only there
          does the bot know it is you.
        </p>
        <div className="agt-actions">
          <Link className="pd-btn pd-btn--primary" href="/dashboard/vault">
            Connect Telegram on the Vault page
          </Link>
        </div>
      </>
    );
  }
  if (stopped) {
    return (
      <p className="agt-quiet">
        Your agent is stopped, so it cannot get a bot now.{" "}
        <Link className="text-link" href="/dashboard/agent">
          Resume it
        </Link>{" "}
        first.
      </p>
    );
  }

  const openUntil = link?.expires_at ?? telegram.pending_expires_at;
  return (
    <>
      <p className="you-line">
        Telegram opens and asks you to confirm a new bot for {name}. You can change its name and username there. Once
        you confirm, the bot is your agent&apos;s own, and this page shows it.
      </p>
      <HowItAnswers username={null} />
      <div className="agt-actions">
        {link ? (
          <>
            <a className="pd-btn pd-btn--primary" href={link.link} target="_blank" rel="noopener noreferrer">
              Open Telegram
            </a>
            <button type="button" className="pd-btn" onClick={onChanged} disabled={loading}>
              {loading ? "Checking" : "I confirmed it"}
            </button>
          </>
        ) : (
          <button type="button" className="pd-btn pd-btn--primary" onClick={() => void getLink()} disabled={busy || loading}>
            {busy ? "Getting the link" : openUntil !== null ? "Get a new link" : "Make a Telegram bot"}
          </button>
        )}
      </div>
      {openUntil !== null && (
        <p className="you-sub">
          {link ? "This link" : "The link you opened before"} works until {momentWords(openUntil)}, only from the
          Telegram account you connected.
        </p>
      )}
      {error && (
        <p className="sm-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
