import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

const sha256 = (data) => createHash('sha256').update(data).digest();
export const fromUrl64 = (text) => Buffer.from(String(text ?? ''), 'base64url');

// COSE numbers: ES256 and RS256, the two every platform passkey offers.
export const ALGORITHMS = [-7, -257];
const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
// WebAuthn 6.1: 32 bytes of rpIdHash, one of flags, four of the signature counter.
const HEAD_BYTES = 37;

export class PasskeyError extends Error {}

function same(a, b) {
  return a.length === b.length && timingSafeEqual(a, b);
}

function checkClient(clientDataJSON, { type, challenge, origin }) {
  const raw = fromUrl64(clientDataJSON);
  let client;
  try {
    client = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    throw new PasskeyError('the passkey answer is not readable', { cause: error });
  }
  if (client.type !== type) throw new PasskeyError('wrong kind of passkey answer');
  if (!same(fromUrl64(client.challenge), fromUrl64(challenge))) throw new PasskeyError('not an answer to this question');
  if (client.origin !== origin || client.crossOrigin === true) throw new PasskeyError('made on another site');
  return raw;
}

function checkAuthenticator(authenticatorData, rpId) {
  const data = fromUrl64(authenticatorData);
  if (data.length < HEAD_BYTES) throw new PasskeyError('the passkey data is cut short');
  if (!same(data.subarray(0, 32), sha256(rpId))) throw new PasskeyError('made for another site');
  if (!(data[32] & USER_PRESENT) || !(data[32] & USER_VERIFIED)) throw new PasskeyError('the device did not check its user');
  return { data, counter: data.readUInt32BE(33) };
}

function publicKey({ publicKey: spki, alg }) {
  if (!ALGORITHMS.includes(alg)) throw new PasskeyError('that kind of passkey is not supported');
  const key = createPublicKey({ key: fromUrl64(spki), format: 'der', type: 'spki' });
  const wanted = alg === -7 ? 'ec' : 'rsa';
  if (key.asymmetricKeyType !== wanted || (wanted === 'ec' && key.asymmetricKeyDetails.namedCurve !== 'prime256v1')) {
    throw new PasskeyError('the key does not fit its kind');
  }
  return key;
}

// No attestation is asked for, so this proves the new passkey answered our question on our site, not what made it.
// Who may enroll at all is decided before: the setup code, or an owner who is signed in.
export function checkNewPasskey(made, { challenge, origin, rpId }) {
  checkClient(made.clientDataJSON, { type: 'webauthn.create', challenge, origin });
  checkAuthenticator(made.authenticatorData, rpId);
  if (!/^[A-Za-z0-9_-]{16,1400}$/.test(made.id ?? '')) throw new PasskeyError('no credential id'); // base64url
  publicKey(made);
  return { id: made.id, publicKey: made.publicKey, alg: made.alg };
}

// Returns the counter to keep. Synced passkeys always send 0; one that counts must count up, or it was copied.
export function checkSignIn(passkey, answer, { challenge, origin, rpId }) {
  const client = checkClient(answer.clientDataJSON, { type: 'webauthn.get', challenge, origin });
  const { data, counter } = checkAuthenticator(answer.authenticatorData, rpId);
  if (!verify('sha256', Buffer.concat([data, sha256(client)]), publicKey(passkey), fromUrl64(answer.signature))) {
    throw new PasskeyError('the signature does not match');
  }
  if ((counter || passkey.counter) && counter <= passkey.counter) throw new PasskeyError('this passkey looks copied');
  return counter;
}
