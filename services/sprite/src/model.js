import { GatewayError, callConnector } from './gateway.js';

const TIMEOUT_MS = 90_000;
// Models that think first spend most of this before the first word of the answer; a short limit cuts the answer off.
const MAX_TOKENS = 3000;

export class ModelError extends Error {}

// A chat model behind a connector that speaks the chat-completions shape. Which model is a setting of the machine.
export class Model {
  constructor({ connector, model, listEffort = () => '', call = callConnector }) {
    Object.assign(this, { connector, model, listEffort, call });
  }

  async chat({ messages, tools = [], maxTokens = MAX_TOKENS, effort = '' }) {
    const connector = await this.connector();
    const model = this.model();
    if (!connector || !model) throw new ModelError('no model is connected yet');
    const body = { model, messages, max_tokens: maxTokens, temperature: 0.3, ...(tools.length && { tools }), ...(effort && { reasoning_effort: effort }) };
    let answer;
    try {
      const response = await this.call(connector, '/v1/chat/completions', { method: 'POST', body, timeoutMs: TIMEOUT_MS });
      answer = await response.json();
    } catch (error) {
      const why = error instanceof GatewayError ? error.message : 'its answer was not readable';
      throw new ModelError(`the model did not answer: ${why}`, { cause: error });
    }
    const message = answer?.choices?.[0]?.message;
    if (!message) throw new ModelError('the model sent no message');
    return { text: String(message.content ?? '').trim(), calls: (message.tool_calls ?? []).map(readCall), raw: message };
  }

  // For lists the code reads. A model that answers in prose gives null, and the caller does without.
  async json(messages, options) {
    const { text } = await this.chat({ messages, effort: this.listEffort(), ...options });
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end < start) {
      console.warn('the model sent no list');
      return null;
    }
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch (error) {
      console.warn(`model list not readable: ${error.message}`);
      return null;
    }
  }
}

function readCall({ id, function: fn }) {
  if (typeof fn?.arguments === 'object') return { id, name: fn.name, params: fn.arguments };
  try {
    return { id, name: fn?.name, params: JSON.parse(fn?.arguments || '{}') };
  } catch (error) {
    return { id, name: fn?.name, params: null, problem: error.message };
  }
}
