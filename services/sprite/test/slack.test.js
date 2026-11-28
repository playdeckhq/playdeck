import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Slack } from '../src/slack.js';

// A Slack with the named connectors connected. Each call is kept as [provider, path, body].
function slackWith(connected, answer = { ok: true }) {
  const calls = [];
  const slack = new Slack({
    connector: async (provider) => (connected.includes(provider) ? { provider } : null),
    call: async (connector, path, { body }) => { calls.push([connector.provider, path, body]); return { json: async () => answer }; },
  });
  return { slack, calls };
}

test('a post the owner asked for goes out as the owner, a note to the owner comes from the bot', async () => {
  const { slack, calls } = slackWith(['slack', 'slack_bot']);
  assert.equal(await slack.post('#general', '1.4.2 is out'), 'posted');
  assert.equal(await slack.post('#replica', 'needs your yes', { as: 'bot' }), 'posted');
  assert.deepEqual(calls, [
    ['slack', '/chat.postMessage', { channel: '#general', text: '1.4.2 is out' }],
    ['slack_bot', '/chat.postMessage', { channel: '#replica', text: 'needs your yes' }],
  ]);
});

test('with one Slack connector it does both, and with none it says so before calling anything', async () => {
  for (const only of ['slack', 'slack_bot']) {
    const { slack, calls } = slackWith([only]);
    await slack.post('#general', 'hello');
    await slack.post('#general', 'hello', { as: 'bot' });
    assert.deepEqual(calls.map(([provider]) => provider), [only, only]);
  }
  const { slack, calls } = slackWith([]);
  await assert.rejects(slack.post('#general', 'hello'), /Slack is not connected/);
  assert.equal(calls.length, 0);
});

test('a refusal that comes with status 200 is read, in words the owner can act on', async () => {
  await assert.rejects(slackWith(['slack_bot'], { ok: false, error: 'not_in_channel' }).slack.post('#general', 'hello'), /invite it there first/);
  await assert.rejects(slackWith(['slack'], { ok: false, error: 'channel_not_found' }).slack.post('#nope', 'hello'), /no channel of that name/);
  await assert.rejects(slackWith(['slack'], { ok: false, error: 'ratelimited' }).slack.post('#general', 'hello'), /Slack said ratelimited/);
  await assert.rejects(slackWith(['slack'], { ok: false }).slack.post('#general', 'hello'), /Slack said no/);
});
