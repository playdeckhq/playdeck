import { callConnector } from './gateway.js';
import { AbilityError } from './trouble.js';

const TOOL_MS = 30_000;
// The owner's main calendar, as Google names it.
const MAIN = 'primary';
const words = (value, max) => String(value ?? '').trim().slice(0, max);

// Google Calendar through Composio, like the mail: it holds the owner's Google sign-in and the gateway holds the key
// to it. Two things are done here and no more: reading when the owner is busy, and adding a meeting they said yes to.
// What the events are about is never read.
export class Calendar {
  constructor({ connector, account, call = callConnector }) {
    Object.assign(this, { connector, account, call });
  }

  on() {
    return Boolean(this.account());
  }

  async #tool(slug, args) {
    const connector = await this.connector();
    const account = this.account();
    if (!connector || !account) throw new AbilityError('Google Calendar is not connected');
    const response = await this.call(connector, `/api/v3.1/tools/execute/${slug}`, { method: 'POST', body: { connected_account_id: account, arguments: args }, timeoutMs: TOOL_MS });
    const answer = await response.json();
    // A refusal comes with status 200, so the answer has to be read.
    if (answer?.successful !== true) throw new AbilityError(`Google Calendar did not do it: ${words(answer?.error, 200) || 'no reason given'}`);
    return answer.data ?? {};
  }

  // The stretches the owner is busy in, as { start, end }. Google answers { calendars: { primary: { busy: [...] } } };
  // an answer without that list is refused, never read as a free week: a meeting must not land on one it could not see.
  async busy(from, to) {
    const data = await this.#tool('GOOGLECALENDAR_FREE_BUSY_QUERY', { items: [MAIN], timeMin: from, timeMax: to, timeZone: 'UTC' });
    const list = (data.calendars ?? data.response_data?.calendars)?.[MAIN]?.busy;
    if (!Array.isArray(list)) throw new AbilityError('Google Calendar did not say when you are busy');
    return list.map(({ start, end }) => ({ start: new Date(start), end: new Date(end) }))
      .filter(({ start, end }) => !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()))
      .map(({ start, end }) => ({ start: start.toISOString(), end: end.toISOString() }));
  }

  // The event is the owner's alone: nobody is invited by it and no video room is made, both of which the service would
  // otherwise do without being asked.
  async add({ title, start, minutes }) {
    await this.#tool('GOOGLECALENDAR_CREATE_EVENT', {
      calendar_id: MAIN,
      summary: words(title, 200),
      // The service takes a clock time and a zone apart; the time is already UTC.
      start_datetime: new Date(start).toISOString().slice(0, 19),
      timezone: 'UTC',
      event_duration_hour: Math.floor(minutes / 60),
      event_duration_minutes: minutes % 60,
      send_updates: 'none',
      create_meeting_room: false,
    });
    return 'added';
  }
}
