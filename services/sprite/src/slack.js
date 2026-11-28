import { callConnector } from './gateway.js';

// The gateway has two Slack connectors: "slack" acts as the owner, "slack_bot" is a bot in the workspace. What the
// owner asked to be posted goes out under their own name. A note to the owner comes from the bot, because Slack does
// not notify people of their own messages. With only one of the two connected, that one does both.
const ORDER = { owner: ['slack', 'slack_bot'], bot: ['slack_bot', 'slack'] };

// Slack's commonest refusals, in words the owner can act on.
const WHY = {
  not_in_channel: 'it is not in that channel yet: invite it there first',
  channel_not_found: 'it found no channel of that name',
};

export class Slack {
  // `connector(provider)` gives the connected connector of that provider, or null.
  constructor({ connector, call = callConnector }) {
    Object.assign(this, { connector, call });
  }

  async #connectorFor(as) {
    for (const provider of ORDER[as]) {
      const found = await this.connector(provider);
      if (found) return found;
    }
    return null;
  }

  // `as` is 'owner' for a post the owner asked for, 'bot' for a note to the owner.
  async post(channel, text, { as = 'owner' } = {}) {
    const connector = await this.#connectorFor(as);
    if (!connector) throw new Error('Slack is not connected');
    const response = await this.call(connector, '/chat.postMessage', { method: 'POST', body: { channel, text } });
    const answer = await response.json();
    // Slack answers 200 with ok: false when it refuses, so the answer has to be read.
    if (!answer.ok) throw new Error(`Slack said ${WHY[answer.error] ?? answer.error ?? 'no'}`);
    return 'posted';
  }
}
