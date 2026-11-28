import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Log } from './log.js';

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export class LockedError extends Error {}
export class WrongKeyError extends Error {}

function seal(key, text, bound) {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(Buffer.from(bound));
  return Buffer.concat([nonce, cipher.update(text), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

function open(key, sealed, bound) {
  const raw = Buffer.from(sealed, 'base64');
  if (raw.length < NONCE_BYTES + TAG_BYTES) throw new Error('too short to be a sealed value');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES })
    .setAAD(Buffer.from(bound)).setAuthTag(raw.subarray(-TAG_BYTES));
  return Buffer.concat([decipher.update(raw.subarray(NONCE_BYTES, -TAG_BYTES)), decipher.final()]);
}

// The owner's key is 32 random bytes made on their own device (a passkey's PRF output, or a recovery key). A typed
// password is refused by its length: it could be guessed from a stolen disk, and there is no slow hash here.
function wrappingKey(ownerKey, salt) {
  if (!Buffer.isBuffer(ownerKey) || ownerKey.length !== KEY_BYTES) throw new TypeError('the owner key is 32 bytes');
  return Buffer.from(hkdfSync('sha256', ownerKey, Buffer.from(salt, 'hex'), 'playdeck owner memory v1', KEY_BYTES));
}

// A Log whose lines only the owner's key can open. The key is never written: it is held in memory while unlocked and
// lost on lock, on a restart and when the owner's time runs out. Someone with the disk can still delete the file or
// put back an older copy of it; they cannot read it, change a line, or move one.
export class SealedLog {
  #head = null;
  #key = null;
  #wrap = null;
  #log = null;
  #records = null;
  #until = 0;
  #timer = null;

  constructor(path, { now = () => new Date() } = {}) {
    this.path = path;
    this.headPath = `${path}.head`;
    this.now = now;
  }

  get enrolled() {
    return existsSync(this.headPath);
  }

  get unlocked() {
    if (this.#key && this.now().getTime() >= this.#until) this.lock();
    return this.#key !== null;
  }

  get unlockedUntil() {
    return this.unlocked ? new Date(this.#until).toISOString() : null;
  }

  // Refused when a memory exists, so nobody can replace the owner's key by enrolling again.
  enroll(ownerKey) {
    if (this.enrolled) throw new Error('this memory already has an owner');
    if (this.#lineFiles().length) throw new Error('lines of a memory without its head: refusing to start over them');
    const salt = randomBytes(KEY_BYTES).toString('hex');
    this.#writeHead({ id: randomUUID(), salt }, wrappingKey(ownerKey, salt), randomBytes(KEY_BYTES));
  }

  // The lines that go with a head are in a file named after the head's id.
  #linesPath(id) {
    return `${this.path}.${id}.jsonl`;
  }

  #lineFiles() {
    const folder = dirname(this.path);
    if (!existsSync(folder)) return [];
    const start = `${basename(this.path)}.`;
    // A finished line file, or one a rewrite was still writing.
    return readdirSync(folder).filter((file) => file.startsWith(start) && /\.jsonl(\.tmp)?$/.test(file)).map((file) => join(folder, file));
  }

  // The head holds the data key, sealed for the owner. `id` ties every line to this head.
  #writeHead({ id, salt }, wrap, key) {
    const head = { v: 1, id, salt, key: seal(wrap, key, `head ${id}`) };
    writeFileSync(`${this.headPath}.tmp`, `${JSON.stringify(head)}\n`, { mode: 0o600, flush: true });
    renameSync(`${this.headPath}.tmp`, this.headPath);
    return head;
  }

  unlock(ownerKey, { forMs }) {
    if (!this.enrolled) throw new Error('this memory has no owner yet');
    if (!(forMs > 0)) throw new TypeError('say for how long');
    const { head, key, wrap } = this.#openHead(ownerKey);
    const log = new Log(this.#linesPath(head.id));
    const records = log.records.map((line, index) => {
      try {
        return JSON.parse(open(key, line.s, `${head.id} ${index}`));
      } catch (error) {
        throw new Error(`line ${index + 1} of the memory was changed or is damaged`, { cause: error });
      }
    });
    this.lock();
    this.#removeStrays(head.id);
    this.#head = head;
    this.#key = key;
    this.#wrap = wrap;
    this.#log = log;
    this.#records = records;
    this.#until = this.now().getTime() + forMs;
    // Longest delay setTimeout takes. `unlocked` checks the clock as well, so a longer time still ends when it should.
    this.#timer = setTimeout(() => this.unlocked || this.lock(), Math.min(forMs, 2 ** 31 - 1));
    this.#timer.unref();
  }

  // What a stop in the middle of a rewrite leaves behind. No head opens it any more.
  #removeStrays(id) {
    this.#lineFiles().filter((file) => file !== this.#linesPath(id)).forEach((file) => rmSync(file));
  }

  #openHead(ownerKey) {
    const head = JSON.parse(readFileSync(this.headPath, 'utf8'));
    const wrap = wrappingKey(ownerKey, head.salt);
    try {
      return { head, wrap, key: open(wrap, head.key, `head ${head.id}`) };
    } catch (error) {
      throw new WrongKeyError('that key does not open this memory', { cause: error });
    }
  }

  lock() {
    clearTimeout(this.#timer);
    this.#key?.fill(0);
    this.#wrap?.fill(0);
    this.#head = this.#key = this.#wrap = this.#log = this.#records = this.#timer = null;
  }

  #need() {
    if (!this.unlocked) throw new LockedError('the memory is locked');
  }

  get records() {
    this.#need();
    return this.#records;
  }

  append(record) {
    this.#need();
    this.#log.append({ s: seal(this.#key, JSON.stringify(record), `${this.#head.id} ${this.#records.length}`) });
    this.#records.push(record);
  }

  // Forgetting writes the kept lines again under a new data key. The head is replaced last and in one step: a stop
  // before it leaves the old pair as it was, and after it the new head opens none of the old lines. Old lines a disk or
  // a backup still has can be read only with the head of that time and the owner's key of that time, both.
  rewrite(records) {
    this.#need();
    const id = randomUUID();
    const key = randomBytes(KEY_BYTES);
    const log = new Log(this.#linesPath(id));
    log.rewrite(records.map((record, index) => ({ s: seal(key, JSON.stringify(record), `${id} ${index}`) })));
    this.#head = this.#writeHead({ id, salt: this.#head.salt }, this.#wrap, key);
    this.#key.fill(0);
    this.#key = key;
    this.#log = log;
    this.#records = [...records];
    this.#removeStrays(id);
  }

  // For a new passkey, or a recovery key after a lost device. The lines get a new data key too: the lost key and an old
  // copy of the head must not open anything written after this.
  changeKey(ownerKey, newOwnerKey) {
    const salt = randomBytes(KEY_BYTES).toString('hex');
    const wrap = wrappingKey(newOwnerKey, salt);
    this.unlock(ownerKey, { forMs: 60_000 });
    this.#wrap.fill(0);
    this.#wrap = wrap;
    this.#head = { ...this.#head, salt };
    this.rewrite(this.#records);
    this.lock();
  }
}
