// The door for the owner's own software agents: the Model Context Protocol over plain HTTP POST, one JSON-RPC message
// per request (the 2025-06-18 version of the protocol dropped batches). Two tools: ask the replica about its owner, and
// propose a fact, which waits for the owner like anything else the replica would do.

// The versions this door speaks, newest first. A client asking for another gets the newest, as the protocol says.
const VERSIONS = ['2025-06-18', '2025-03-26'];
const QUESTION_CHARS = 1000;
const FACT_CHARS = 160;

const text = { type: 'string' };
export const TOOLS = [
  {
    name: 'ask_replica',
    title: 'Ask the replica about its owner',
    description: 'Ask what its owner shared: what they work on, how they like things done, how they write. It answers only from what the owner chose to share, and how they write.',
    inputSchema: { type: 'object', properties: { question: text }, required: ['question'] },
  },
  {
    name: 'propose_fact',
    title: 'Propose a fact about the owner',
    description: 'Suggest one lasting fact you learned about the owner while working with them. It is kept only if the owner says yes.',
    inputSchema: { type: 'object', properties: { subject: text, relation: text, object: text }, required: ['subject', 'relation', 'object'] },
  },
];

export class McpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// JSON-RPC's own codes.
const INVALID_REQUEST = -32600;
const NO_METHOD = -32601;
const BAD_PARAMS = -32602;

function words(value, label, max) {
  if (typeof value !== 'string' || !value.trim()) throw new McpError(BAD_PARAMS, `${label} is empty`);
  if (value.length > max) throw new McpError(BAD_PARAMS, `${label} is longer than ${max} characters`);
  return value.trim();
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const result = (id, value) => ({ jsonrpc: '2.0', id, result: value });
const failure = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
// A tool that runs and fails says so in its result, so the calling model can read why; protocol faults are errors.
const said = (message, isError = false) => ({ content: [{ type: 'text', text: message }], isError });

// `ask(question)` and `propose(fact)` come from the agent, already tied to the connection that called.
export async function handleMcp(message, { ask, propose, version }) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return failure(message?.id, INVALID_REQUEST, 'one JSON-RPC 2.0 message per request');
  }
  const { id, method, params = {} } = message;
  // A notification has no id and gets no answer.
  if (id === undefined) return null;
  try {
    if (!isObject(params)) throw new McpError(BAD_PARAMS, 'params is an object');
    if (method === 'initialize') {
      const asked = params.protocolVersion;
      return result(id, {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'playdeck-replica', title: 'Playdeck replica', version },
        instructions: 'This is a replica of the person you work for. Ask it about them before you guess; propose what you learn.',
      });
    }
    if (method === 'ping') return result(id, {});
    if (method === 'tools/list') return result(id, { tools: TOOLS });
    if (method === 'tools/call') return result(id, await call(params, { ask, propose }));
    throw new McpError(NO_METHOD, `no method ${method}`);
  } catch (error) {
    if (error instanceof McpError) return failure(id, error.code, error.message);
    throw error;
  }
}

async function call({ name, arguments: input = {} }, { ask, propose }) {
  if (!isObject(input)) throw new McpError(BAD_PARAMS, 'arguments is an object');
  if (name === 'ask_replica') {
    try {
      return said(await ask(words(input.question, 'the question', QUESTION_CHARS)));
    } catch (error) {
      if (error instanceof McpError) throw error;
      return said(`It could not answer: ${error.message}`, true);
    }
  }
  if (name === 'propose_fact') {
    const fact = { subject: words(input.subject, 'the subject', FACT_CHARS), relation: words(input.relation, 'the relation', FACT_CHARS), object: words(input.object, 'the object', FACT_CHARS) };
    try {
      return said(await propose(fact));
    } catch (error) {
      return said(`It was not proposed: ${error.message}`, true);
    }
  }
  throw new McpError(BAD_PARAMS, `no tool ${name}`);
}
