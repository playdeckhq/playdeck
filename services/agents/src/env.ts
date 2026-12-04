import type { BrowserWorker } from "@cloudflare/puppeteer";
import type { AgentBody } from "./body";
import type { AgentBrowser } from "./browser";
import type { AgentChannels } from "./channels";
import type { AgentComputer } from "./computer";

/** Bindings of playdeck-agents (wrangler.jsonc). Secrets are optional here because a missing one must fail closed. */
export interface Env {
  readonly AGENT_BODY: DurableObjectNamespace<AgentBody>;
  /** One computer per agent, keyed by the agent's name. Only AgentBody uses this binding: the body owns the guard. */
  readonly AGENT_COMPUTER: DurableObjectNamespace<AgentComputer>;
  /** /workspace archives, written and read only through DirectoryBackupGateway; the container never holds R2 credentials. */
  readonly WORKSPACES: R2Bucket;
  readonly DIRECTORY: D1Database;
  /** Service binding to persona-api, the API. The body reads levels through it and never over the public internet. */
  readonly API: Fetcher;
  readonly INVITE_ONLY: string;
  /** Comma-separated keys the API may use to call `/internal/*`. Unset or empty: every internal route answers 503. */
  readonly BODY_KEYS?: string;
  /** The body's own key for the API's level route; the API takes it through AGENTS_BODY_API_KEYS and nowhere else. */
  readonly API_KEY?: string;
  /** Idle minutes before a computer is saved and stopped, in ms. Unset: 10 minutes. Changed only by redeploying. */
  readonly IDLE_LIMIT_MS?: string;
  /** The domain whose single-label hosts are agents' pages (`<name>.playdeck.co`). Unset: no host is a page. */
  readonly AGENT_DOMAIN?: string;
  /** The remote browser (plan 4.7). Without it the browser routes answer 503 browser_not_configured. */
  readonly BROWSER?: BrowserWorker;
  /** One browser session keeper per agent, keyed by the agent's name. */
  readonly AGENT_BROWSER?: DurableObjectNamespace<AgentBrowser>;
  /** One AgentChannels object per agent, keyed by its name (src/channels.ts). Without it every channel route answers 503. */
  readonly AGENT_CHANNELS?: DurableObjectNamespace<AgentChannels>;
  /** Seals bot and interaction tokens and derives the manager webhook's secret. At least 32 characters. */
  readonly CHANNEL_TOKEN_KEY?: string;
  /** The manager bot's token, with Bot Management Mode on. Entered by the owner of the account, never in a file. */
  readonly TELEGRAM_MANAGER_BOT_TOKEN?: string;
  /**
   * The Discord application's public key (hex), from its General Information page. A var: it is public. Unset or
   * empty: every Discord route answers 503 not_configured.
   */
  readonly DISCORD_PUBLIC_KEY?: string;
  /** The Discord application's id, from the same page. A var. Unset or empty: every Discord route answers 503. */
  readonly DISCORD_APPLICATION_ID?: string;
  /** The application's bot token, used once to register /ask. Unset: only that route answers 503. */
  readonly DISCORD_BOT_TOKEN?: string;
  /** The Slack app's client id and secret, for its OAuth v2 install. Unset: the Slack routes answer 503. */
  readonly SLACK_CLIENT_ID?: string;
  readonly SLACK_CLIENT_SECRET?: string;
  /** The Slack app's signing secret, which every Events API request is signed with. Unset: the Slack routes answer 503. */
  readonly SLACK_SIGNING_SECRET?: string;
  /**
   * The domain of agents' mailboxes (`<name>@<MAIL_DOMAIN>`, plan 4.6). The only place it is written is
   * wrangler.jsonc. Unset: every incoming mail is refused and nothing is sent.
   */
  readonly MAIL_DOMAIN?: string;
  /** Sends the owner-approved mail (Email Service `send_email` binding). Unset: the send route answers 503. */
  readonly MAIL_OUT?: SendEmail;
}
