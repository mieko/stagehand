import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from '../../addons/stagehand/client.mjs';
import { launchFixture } from './fixture.mjs';

test('a stock observer follows local play with no tools or actions', async (t) => {
  const host = await launchFixture({ fixture: 'spectator', features: [] });
  const game = await connect(host.connectionUrl);
  t.after(async () => {
    game.close();
    await host.stop();
  });
  assert.deepEqual(game.session.features, []);
  const redTeam = (await game.listServices()).find(service => service.label === 'RedTeam');
  assert.equal(redTeam.version, '2');
  assert.deepEqual(redTeam.operations, []);
  assert.equal(game.service('Other').spectate, undefined);
  const first = await game.spectateOnce();
  const scores = [first.view.score];
  for await (const frame of game.spectate({ signal: AbortSignal.timeout(2000) })) {
    assert.ok(frame.view.score > scores.at(-1));
    scores.push(frame.view.score);
    if (scores.length === 3) break;
  }
  const red = game.service('RedTeam');
  assert.ok((await red.spectateOnce({ timeoutMs: 1500 })).view.score > scores.at(-1));
});

test('viewpoints keep independent continuations across waits, peers and match lifetimes', async (t) => {
  const host = await launchFixture({ fixture: 'spectator', features: [], enabled: ['matches'] });
  const game = await connect(host.connectionUrl);
  const observer = await connect(host.connectionUrl);
  t.after(async () => {
    game.close();
    observer.close();
    await host.stop();
  });
  await assert.rejects(game.spectateOnce(), /[Aa]mbiguous/);
  assert.throws(() => game.spectate(), /[Aa]mbiguous/);
  const red = game.service('RedTeam');
  const first = await red.spectateOnce();
  assert.equal(first.view.players[0].at.type, 'Vector2');
  first.view.score = 42;
  assert.equal(await red.spectateOnce({ timeoutMs: 40 }), null);
  assert.equal((await game.service('BlueTeam').spectateOnce()).view.score, 0);
  assert.equal((await observer.service('RedTeam').spectateOnce()).view.score, 0);
  const matches = game.service('Matches');
  const privateView = await matches.watch();
  assert.equal(privateView, await matches.watch());
  assert.equal(game.service('Private'), undefined);
  const stream = privateView.spectate();
  const frame = (await stream.next()).value;
  const wait = assert.rejects(stream.next(), /removed/);
  await matches.finish();
  await wait;
  const replacement = await matches.watch();
  assert.notEqual(replacement, privateView);
  assert.deepEqual(await replacement.spectateOnce(), frame);
  const control = new AbortController();
  const pending = red.spectate({ signal: control.signal }).next();
  await assert.rejects(red.spectateOnce(), /already waiting/);
  control.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(await red.spectateOnce({ timeoutMs: 25 }), null);
});
