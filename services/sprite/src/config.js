import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export const DEFAULTS = {
  about: '',
  // Names left out of what it keeps and says.
  leaveOut: [],
  signature: 'Sent by my Playdeck replica, on a rule I set.',
  model: '',
  modelConnector: 'playdeck-model',
  // How hard a model that thinks first should think before a list, where its service takes that ("low").
  listEffort: '',
  telegramConnector: 'playdeck-telegram',
  telegramChat: null,
  slackChannel: '',
  askOn: 'web',
  repos: [],
  // Which connected account at the mail service is the owner's Gmail ("ca_…").
  mailAccount: '',
  watchingMail: false,
  // Which connected account at the same service is the owner's Google Calendar ("ca_…"), and when they take
  // meetings (src/meet.js). Without hours, weekdays from nine to five on the owner's own clock.
  calendarAccount: '',
  // Composio's id of the Google Drive account it may look in.
  driveAccount: '',
  // The owner's switch for looking in Notion. A connector alone gives the replica no reach into it.
  lookInNotion: false,
  meetHours: null,
  watchingMailSince: null,
  watching: false,
  watchingSince: null,
  includeOwn: false,
  awake: false,
  door: false,
  // Other replicas' addresses the owner may ask questions of, each an https origin.
  peers: [],
  // The owner's zone, from their browser, so "tomorrow" is their tomorrow.
  timeZone: 'UTC',
};

// Settings, no secrets.
export class Config {
  #values;

  constructor(path) {
    this.path = path;
    this.#values = { ...DEFAULTS, ...(existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}) };
  }

  get() {
    return this.#values;
  }

  set(changes) {
    const next = { ...this.#values, ...changes };
    writeFileSync(`${this.path}.tmp`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flush: true });
    renameSync(`${this.path}.tmp`, this.path);
    this.#values = next;
  }
}
