import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SignInError } from '../src/owner.js';
import { PasskeyError } from '../src/passkey.js';
import { device, world } from './helpers.js';

test('the setup code makes one owner, once', () => {
  const { agent, dir, code, enroll } = world();
  assert.throws(() => agent.owner.checkCode('guess'), SignInError);
  const first = code();
  enroll();
  assert.equal(existsSync(join(dir, 'setup-code')), false);
  const challenge = agent.owner.challenge();
  assert.throws(() => agent.owner.enroll({ code: first, name: 'Eve', made: device().make(challenge), challenge }), /already has an owner/);
});

test('guessing the code too often changes it', () => {
  const { agent, code } = world();
  const before = code();
  for (let i = 0; i < 10; i += 1) assert.throws(() => agent.owner.checkCode(`guess ${i}`), SignInError);
  assert.notEqual(code(), before);
});

test('a passkey signs in, and the session ends', () => {
  const { agent, clock, enroll } = world();
  const { passkey, token } = enroll();
  assert.equal(agent.owner.isSignedIn(token), true);
  const again = agent.owner.signIn(passkey.answer(agent.owner.challenge()));
  assert.equal(agent.owner.isSignedIn(again), true);
  agent.owner.signOut(again);
  assert.equal(agent.owner.isSignedIn(again), false);
  clock.at = new Date('2026-11-26T10:00:00Z');
  assert.equal(agent.owner.isSignedIn(token), false);
  for (const bad of [undefined, '', 'x']) assert.equal(agent.owner.isSignedIn(bad), false);
});

test('answers that must not sign anyone in', () => {
  const { agent, clock, enroll } = world();
  const { passkey } = enroll();
  const fresh = () => agent.owner.challenge();
  const refused = (answer) => assert.throws(() => agent.owner.signIn(answer), SignInError);
  refused(passkey.answer(fresh(), { origin: 'https://evil.sprites.app' }));
  refused(passkey.answer(fresh(), { rpId: 'evil.sprites.app' }));
  refused(passkey.answer(fresh(), { flags: 0x01 })); // present, but the device did not check who
  refused(passkey.answer(fresh(), { type: 'webauthn.create' }));
  refused({ ...passkey.answer(fresh()), signature: passkey.answer(fresh()).signature });
  refused(device().answer(fresh()));
  refused(passkey.answer('never asked'));
  const used = fresh();
  agent.owner.signIn(passkey.answer(used));
  refused(passkey.answer(used));
  const old = fresh();
  clock.at = new Date(clock.at.getTime() + 11 * 60 * 1000);
  refused(passkey.answer(old));
});

test('a stranger asking for challenges does not push out the one the owner holds', () => {
  const { agent, enroll } = world();
  const { passkey } = enroll();
  const mine = agent.owner.challenge();
  for (let i = 0; i < 5000; i += 1) agent.owner.challenge();
  assert.throws(() => agent.owner.signIn(device().answer(mine)), SignInError);
  assert.equal(agent.owner.isSignedIn(agent.owner.signIn(passkey.answer(mine))), true);
  assert.throws(() => agent.owner.signIn(passkey.answer(mine)), SignInError);
  const bytes = Buffer.from(agent.owner.challenge(), 'base64url');
  bytes[0] ^= 1;
  assert.throws(() => agent.owner.signIn(passkey.answer(bytes.toString('base64url'))), SignInError);
});

test('a counter that does not go up is a copied passkey', () => {
  const { agent, enroll } = world();
  const { passkey } = enroll();
  passkey.count(5);
  agent.owner.signIn(passkey.answer(agent.owner.challenge()));
  assert.throws(() => agent.owner.signIn(passkey.answer(agent.owner.challenge())), /copied/);
  passkey.count(6);
  agent.owner.signIn(passkey.answer(agent.owner.challenge()));
});

test('a key of another kind is refused', () => {
  const { agent } = world();
  const challenge = agent.owner.challenge();
  const made = device().make(challenge);
  assert.throws(() => agent.owner.enroll({ code: 'x' }), SignInError);
  for (const bad of [{ ...made, alg: -8 }, { ...made, alg: -257 }, { ...made, id: 'a b' }]) {
    assert.throws(() => agent.owner.addPasskey({ made: bad, challenge: agent.owner.challenge() }), (error) => error instanceof PasskeyError || error instanceof TypeError);
  }
});

test('an example has a name and no way in, and never takes a real owner\'s place', () => {
  const { agent, dir } = world();
  agent.owner.nameExample('Ines Valcourt');
  const { name, example } = agent.owner.record;
  assert.deepEqual({ name, example, passkeys: agent.owner.passkeys.length }, { name: 'Ines Valcourt', example: true, passkeys: 0 });
  assert.equal(existsSync(join(dir, 'setup-code')), false);
  assert.throws(() => agent.owner.checkCode('anything'), /already has an owner/);
  assert.throws(() => agent.owner.signIn(device().answer(agent.owner.challenge())), SignInError);
  const records = agent.owner.log.records;
  agent.owner.nameExample('Ines Valcourt');
  assert.equal(agent.owner.log.records, records);
  const real = world();
  real.enroll();
  assert.throws(() => real.agent.owner.nameExample('Someone'), SignInError);
  assert.equal(real.agent.owner.record.name, 'Alex');
});
