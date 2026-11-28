import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { PasskeyError, checkNewPasskey, checkSignIn } from './passkey.js';

// Long enough to write down a recovery key between making a passkey and finishing.
const CHALLENGE_MS = 10 * 60 * 1000;
// A challenge: 16 random bytes, the time it ends in 6 bytes, and 16 bytes that only this process can make.
const RANDOM_BYTES = 16;
const PLAIN_BYTES = RANDOM_BYTES + 6;
const CHALLENGE_BYTES = PLAIN_BYTES + 16;
const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_CODE_TRIES = 10;

const hash = (text) => createHash('sha256').update(String(text)).digest('hex');

export class SignInError extends Error {}

// One owner, known by passkeys only. Sessions live in memory: a restart signs everyone out, as it locks the memory.
export class Owner {
  #challengeKey = randomBytes(32);
  #answered = new Map();
  #sessions = new Map();
  #tries = 0;

  constructor({ log, codePath, now = () => new Date() }) {
    Object.assign(this, { log, codePath, now });
    if (!this.enrolled && !existsSync(codePath)) this.#newCode();
  }

  get record() {
    return this.log.records.find((r) => r.kind === 'owner') ?? null;
  }

  get enrolled() {
    return this.record !== null;
  }

  get passkeys() {
    return this.log.records.filter((r) => r.kind === 'passkey');
  }

  // Read from the Sprite's own shell, which only its Fly.io account can open. That is what makes the first visitor to
  // enroll the owner and not a stranger who found the address first.
  #newCode() {
    writeFileSync(this.codePath, `${randomBytes(15).toString('base64url')}\n`, { mode: 0o600, flush: true });
    this.#tries = 0;
  }

  // Anyone can ask for one. Nothing is kept for it, so a stranger asking for thousands cannot push out the owner's.
  challenge() {
    const plain = Buffer.alloc(PLAIN_BYTES);
    randomBytes(RANDOM_BYTES).copy(plain);
    plain.writeUIntBE(this.now().getTime() + CHALLENGE_MS, RANDOM_BYTES, 6);
    return Buffer.concat([plain, this.#mark(plain)]).toString('base64url');
  }

  #mark(plain) {
    return createHmac('sha256', this.#challengeKey).update(plain).digest().subarray(0, CHALLENGE_BYTES - PLAIN_BYTES);
  }

  // Ours, in time and not answered before.
  #checkChallenge(value) {
    const bytes = Buffer.from(String(value ?? ''), 'base64url');
    const plain = bytes.subarray(0, PLAIN_BYTES);
    // The decoder lets padding and spare bits pass, so one challenge has many spellings. Only the one we gave counts,
    // or an answer already spent could come back under another spelling.
    const isOurs = bytes.toString('base64url') === value && bytes.length === CHALLENGE_BYTES && timingSafeEqual(bytes.subarray(PLAIN_BYTES), this.#mark(plain));
    if (!isOurs || plain.readUIntBE(RANDOM_BYTES, 6) < this.now().getTime() || this.#answered.has(value)) throw new SignInError('that took too long, try again');
    return value;
  }

  // Only a good answer is remembered: those are the owner's own, so the list stays short.
  #spend(value) {
    const at = this.now().getTime();
    for (const [key, until] of this.#answered) if (until < at) this.#answered.delete(key);
    this.#answered.set(value, at + CHALLENGE_MS);
  }

  checkCode(code) {
    if (this.enrolled) throw new SignInError('this replica already has an owner');
    const good = timingSafeEqual(Buffer.from(hash(readFileSync(this.codePath, 'utf8').trim())), Buffer.from(hash(String(code ?? '').trim())));
    if (good) return;
    this.#tries += 1;
    if (this.#tries >= MAX_CODE_TRIES) this.#newCode();
    throw new SignInError('that is not the setup code');
  }

  // The site's own address is written down at the first enrollment and every later answer is held to it.
  enroll({ code, name, origin, rpId, made, challenge, wrapped }) {
    this.checkCode(code);
    const passkey = checkNewPasskey(made, { challenge: this.#checkChallenge(challenge), origin, rpId });
    this.#spend(challenge);
    this.log.append({ kind: 'owner', name, origin, rpId, at: this.now().toISOString() });
    this.log.append({ kind: 'passkey', ...passkey, wrapped, counter: 0, at: this.now().toISOString() });
    rmSync(this.codePath);
    return this.#open();
  }

  // An example replica's made-up owner: a name for its page and no passkey, so nobody can sign in as it. With an owner
  // written down no setup code is made either, and the one made before it is removed.
  nameExample(name) {
    if (this.record && !this.record.example) throw new SignInError('this replica has a real owner');
    if (this.record?.name !== name) this.log.rewrite([{ kind: 'owner', name, example: true, at: this.now().toISOString() }]);
    rmSync(this.codePath, { force: true });
  }

  // For someone already signed in.
  addPasskey({ made, challenge, wrapped }) {
    const passkey = checkNewPasskey(made, { challenge: this.#checkChallenge(challenge), ...this.record });
    this.#spend(challenge);
    if (this.passkeys.some((p) => p.id === passkey.id)) throw new SignInError('that passkey is already here');
    this.log.append({ kind: 'passkey', ...passkey, wrapped, counter: 0, at: this.now().toISOString() });
  }

  // After the memory key changes: the passkey that was just used holds the new one, the others hold none.
  rewrap(id, wrapped) {
    this.log.rewrite(this.log.records.map((r) => (r.kind === 'passkey' ? { ...r, wrapped: r.id === id ? wrapped : null } : r)));
  }

  signIn(answer) {
    this.#verify(answer);
    return this.#open();
  }

  // A fresh touch of the passkey for one grave act, on top of being signed in. It opens no new session.
  confirm(answer) {
    this.#verify(answer ?? {});
  }

  #verify({ id, challenge, ...answer }) {
    const passkey = this.passkeys.find((p) => p.id === id);
    const asked = this.#checkChallenge(challenge);
    if (!passkey) throw new SignInError('that passkey is not known here');
    let counter;
    try {
      counter = checkSignIn(passkey, answer, { challenge: asked, ...this.record });
    } catch (error) {
      if (error instanceof PasskeyError) throw new SignInError(error.message, { cause: error });
      throw error;
    }
    this.#spend(asked);
    if (counter !== passkey.counter) this.log.rewrite(this.log.records.map((r) => (r === passkey ? { ...r, counter } : r)));
  }

  #open() {
    const token = randomBytes(32).toString('base64url');
    const at = this.now().getTime();
    for (const [key, until] of this.#sessions) if (until < at) this.#sessions.delete(key);
    this.#sessions.set(hash(token), at + SESSION_MS);
    return token;
  }

  isSignedIn(token) {
    return (this.#sessions.get(hash(token ?? '')) ?? 0) > this.now().getTime();
  }

  signOut(token) {
    this.#sessions.delete(hash(token ?? ''));
  }
}
