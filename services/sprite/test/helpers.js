import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../src/agent.js';

export const ORIGIN = 'https://replica.sprites.app';
export const RP_ID = 'replica.sprites.app';
const sha256 = (data) => createHash('sha256').update(data).digest();

// A device that answers passkey questions the way a browser passes them on.
export function device({ counter = 0 } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const id = randomBytes(16).toString('base64url');
  const client = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const data = (rpId, flags) => {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), count]);
  };
  return {
    id,
    count: (value) => { counter = value; },
    make: (challenge, { origin = ORIGIN, rpId = RP_ID, flags = 0x45 } = {}) => ({
      id,
      alg: -7,
      publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
      clientDataJSON: client('webauthn.create', challenge, origin).toString('base64url'),
      authenticatorData: data(rpId, flags).toString('base64url'),
    }),
    answer: (challenge, { origin = ORIGIN, rpId = RP_ID, flags = 0x05, type = 'webauthn.get' } = {}) => {
      const json = client(type, challenge, origin);
      const auth = data(rpId, flags);
      return { id, challenge, clientDataJSON: json.toString('base64url'), authenticatorData: auth.toString('base64url'), signature: sign('sha256', Buffer.concat([auth, sha256(json)]), privateKey).toString('base64url') };
    },
  };
}

// An agent whose connectors are answered here. `model` gets each chat request and returns the message.
export function world({ model = () => ({ content: 'ok' }), github = () => ({}), mail = () => ({}), connectors, machine, fetchImpl } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-test-'));
  const clock = { at: new Date('2026-11-25T10:00:00Z') };
  const calls = [];
  const list = async () => connectors ?? [
    { provider: 'custom_api', name: 'playdeck-model', baseUrl: 'model' },
    { provider: 'github', name: '', baseUrl: 'github' },
    { provider: 'composio', name: '', baseUrl: 'composio' },
  ];
  const call = async (connector, path, { method = 'GET', body } = {}) => {
    calls.push({ to: connector.baseUrl, path, method, body });
    const answer = connector.baseUrl === 'model' ? { choices: [{ message: await model(body) }] } : connector.baseUrl === 'composio' ? await mail(path.split('/').at(-1), body) : await github(path, { method, body });
    return Response.json(answer);
  };
  const awake = { held: false, problem: null, set: async (on) => { awake.held = on; } };
  const agent = new Agent({ dir, list, call, awake, machine, fetchImpl, now: () => clock.at });
  agent.config.set({ model: 'm', repos: ['acme/site'] });
  const key = randomBytes(32);
  const code = () => readFileSync(join(dir, 'setup-code'), 'utf8').trim();
  const enroll = (passkey = device()) => {
    const challenge = agent.owner.challenge();
    const token = agent.owner.enroll({ code: code(), name: 'Alex', origin: ORIGIN, rpId: RP_ID, made: passkey.make(challenge), challenge, wrapped: 'w' });
    agent.memory.enroll(key);
    agent.unlock(key, 24);
    return { passkey, token };
  };
  return { dir, clock, calls, agent, key, code, enroll };
}

export const toolCall = (name, params) => ({ content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(params) } }] });
