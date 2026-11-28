import { randomBytes, timingSafeEqual } from 'node:crypto';
import { callConnector } from './gateway.js';

const POLL_SECONDS = 10;
const PAIR_MS = 10 * 60 * 1000;
const MAX_TEXT = 3500;

// A bot reached through a connector, so its token stays with the gateway. Only the one chat the owner paired is heard:
// anybody can find a bot and write to it.
export class Telegram {
  #pair = null;
  #offset = 0;
  #asked = new Map();

  constructor({ connector, config, onText, onDecision, call = callConnector, now = () => new Date() }) {
    Object.assign(this, { connector, config, onText, onDecision, call, now });
    this.problem = null;
  }

  async #send(method, body, timeoutMs) {
    const connector = await this.connector();
    if (!connector) throw new Error('Telegram is not connected');
    const response = await this.call(connector, `/${method}`, { method: 'POST', body, timeoutMs });
    return (await response.json()).result;
  }

  // Shown on the owner's page; sent to the bot from the owner's own Telegram.
  pairCode() {
    this.#pair = { code: randomBytes(6).toString('base64url'), until: this.now().getTime() + PAIR_MS };
    return this.#pair.code;
  }

  get paired() {
    return Boolean(this.config.get().telegramChat);
  }

  async say(text) {
    const chat = this.config.get().telegramChat;
    if (!chat) throw new Error('Telegram is not paired');
    return this.#send('sendMessage', { chat_id: chat.id, text: text.slice(0, MAX_TEXT) });
  }

  async ask(text, heldId) {
    const chat = this.config.get().telegramChat;
    if (!chat) throw new Error('Telegram is not paired');
    const sent = await this.#send('sendMessage', {
      chat_id: chat.id,
      text: `${text.slice(0, MAX_TEXT)}\n\nReply to this message with your own words to send those instead.`,
      reply_markup: { inline_keyboard: [[{ text: 'Approve', callback_data: `a:${heldId}` }, { text: 'Decline', callback_data: `d:${heldId}` }]] },
    });
    this.#asked.set(sent.message_id, heldId);
  }

  async tick() {
    if (!(await this.connector())) return;
    try {
      const updates = await this.#send('getUpdates', { offset: this.#offset, timeout: POLL_SECONDS, allowed_updates: ['message', 'callback_query'] }, (POLL_SECONDS + 10) * 1000);
      for (const update of updates) {
        this.#offset = update.update_id + 1;
        await this.#update(update);
      }
      this.problem = null;
    } catch (error) {
      this.problem = error.message;
    }
  }

  #isOwner(from, chat) {
    const known = this.config.get().telegramChat;
    return Boolean(known) && chat?.id === known.id && from?.id === known.user && chat?.type === 'private';
  }

  async #update({ message, callback_query: press }) {
    if (message?.text?.startsWith('/start ')) return this.#tryPair(message);
    if (press && this.#isOwner(press.from, press.message?.chat)) {
      // The button's data: a or d, a colon, and the id of the held request.
      const [, kind, id] = /^([ad]):([0-9a-f-]{36})$/.exec(press.data ?? '') ?? [];
      if (!id) return;
      const outcome = await this.onDecision({ id, yes: kind === 'a' });
      await this.#send('answerCallbackQuery', { callback_query_id: press.id });
      return this.say(outcome);
    }
    if (message?.text && this.#isOwner(message.from, message.chat)) {
      const held = this.#asked.get(message.reply_to_message?.message_id);
      return this.say(held ? await this.onDecision({ id: held, yes: true, words: message.text }) : await this.onText(message.text));
    }
  }

  async #tryPair({ text, chat, from }) {
    const pair = this.#pair;
    const given = Buffer.from(text.slice('/start '.length).trim());
    const wanted = Buffer.from(pair?.code ?? '');
    if (!pair || pair.until < this.now().getTime() || chat.type !== 'private' || given.length !== wanted.length || !timingSafeEqual(given, wanted)) return;
    this.#pair = null;
    this.config.set({ telegramChat: { id: chat.id, user: from.id } });
    await this.say('Paired. I will ask you here, and you can write to me here.');
  }
}
