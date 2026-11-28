// The memory key is made here, on the owner's device. It is kept only as the recovery key the owner writes down and as
// a copy wrapped by what their passkey alone can answer. The server never stores it.
const SALT_TEXT = 'playdeck memory key v1';
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford's base32: no I, L, O or U to misread
const KEY_BYTES = 32;

export const toUrl64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const fromUrl64 = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
export const newKey = () => crypto.getRandomValues(new Uint8Array(KEY_BYTES));

export function toRecovery(key) {
  let bits = 0;
  let held = 0;
  let out = '';
  for (const byte of key) {
    held = (held << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += LETTERS[(held >> bits) & 31];
    }
    held &= (1 << bits) - 1;
  }
  if (bits) out += LETTERS[(held << (5 - bits)) & 31];
  return out.match(/.{1,4}/g).join(' '); // groups of four
}

export function fromRecovery(text) {
  const clean = text.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1'); // what people mistype
  const key = new Uint8Array(KEY_BYTES);
  let bits = 0;
  let held = 0;
  let at = 0;
  for (const letter of clean) {
    const value = LETTERS.indexOf(letter);
    if (value < 0) return null;
    held = (held << 5) | value;
    bits += 5;
    if (bits >= 8 && at < KEY_BYTES) {
      bits -= 8;
      key[at] = (held >> bits) & 255;
      at += 1;
    }
    held &= (1 << bits) - 1;
  }
  return at === KEY_BYTES && clean.length === 52 ? key : null;
}

const salt = async () => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SALT_TEXT)));
const prf = async () => ({ prf: { eval: { first: await salt() } } });

async function wrapper(secret) {
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new TextEncoder().encode('playdeck wrap v1') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function wrap(key, secret) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await wrapper(secret), key));
  return toUrl64(Uint8Array.from([...iv, ...sealed]));
}

async function unwrap(wrapped, secret) {
  const raw = fromUrl64(wrapped);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, await wrapper(secret), raw.slice(12)));
}

// Makes the passkey and wraps the key with it. `wrapped` is null on a device whose passkeys cannot do that; the
// recovery key then opens the memory each time.
export async function makePasskey({ challenge, name, key, exclude = [] }) {
  const made = await navigator.credentials.create({
    publicKey: {
      challenge: fromUrl64(challenge),
      rp: { id: location.hostname, name: 'Playdeck' },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name, displayName: name },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: exclude.map((id) => ({ type: 'public-key', id: fromUrl64(id) })),
      extensions: await prf(),
    },
  });
  const extra = made.getClientExtensionResults().prf;
  let secret = extra?.results?.first;
  if (!secret && extra?.enabled) {
    // Some devices answer only when asked again. This answer never leaves the page, so its challenge is our own.
    const again = await navigator.credentials.get({ publicKey: { challenge: newKey(), rpId: location.hostname, userVerification: 'required', allowCredentials: [{ type: 'public-key', id: made.rawId }], extensions: await prf() } });
    secret = again.getClientExtensionResults().prf?.results?.first;
  }
  return {
    wrapped: secret ? await wrap(key, secret) : null,
    made: {
      id: made.id,
      alg: made.response.getPublicKeyAlgorithm(),
      publicKey: toUrl64(made.response.getPublicKey()),
      clientDataJSON: toUrl64(made.response.clientDataJSON),
      authenticatorData: toUrl64(made.response.getAuthenticatorData()),
    },
  };
}

// One touch signs in and, where the passkey can, opens the memory key as well. The wrapped key comes with the list for
// someone signed in, and with the answer to the sign-in for someone who was not.
export async function usePasskey({ challenge, passkeys }) {
  const got = await navigator.credentials.get({
    publicKey: {
      challenge: fromUrl64(challenge),
      rpId: location.hostname,
      userVerification: 'required',
      allowCredentials: passkeys.map(({ id }) => ({ type: 'public-key', id: fromUrl64(id) })),
      extensions: await prf(),
    },
  });
  const secret = got.getClientExtensionResults().prf?.results?.first;
  const open = async (wrapped) => (secret && wrapped ? unwrap(wrapped, secret) : null);
  return {
    key: await open(passkeys.find(({ id }) => id === got.id)?.wrapped),
    open,
    answer: {
      id: got.id,
      challenge,
      clientDataJSON: toUrl64(got.response.clientDataJSON),
      authenticatorData: toUrl64(got.response.authenticatorData),
      signature: toUrl64(got.response.signature),
    },
  };
}

// One touch opens the old key and wraps the new one for the same passkey.
export async function rewrap({ passkeys }, fresh) {
  // This answer never leaves the page, so its challenge is our own.
  const got = await navigator.credentials.get({
    publicKey: { challenge: newKey(), rpId: location.hostname, userVerification: 'required', allowCredentials: passkeys.map(({ id }) => ({ type: 'public-key', id: fromUrl64(id) })), extensions: await prf() },
  });
  const secret = got.getClientExtensionResults().prf?.results?.first;
  const wrapped = passkeys.find(({ id }) => id === got.id)?.wrapped;
  return secret && wrapped ? { key: await unwrap(wrapped, secret), id: got.id, wrapped: await wrap(fresh, secret) } : { key: null };
}
