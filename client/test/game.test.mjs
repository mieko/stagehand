import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './fixture.mjs';
import { defineGame } from '../../addons/stagehand/client.mjs';

const roster = { label: 'close', contract: 'Roster', version: '1' };

test('game connectors select a root, preserve caller bindings and await setup once', async (t) => {
  const host = await launchFixture({ fixture: 'services', features: [] });
  t.after(() => host.stop());
  const setups = [];
  const open = defineGame({
    services: { roster },
    root: 'roster',
    async setup(game, options) {
      await game.reset();
      setups.push([game, options]);
      return 'ignored';
    },
  });
  const options = {
    services: { controls: { label: 'input', contract: 'GameControls', version: '1' } },
  };
  const game = await open(host.connectionUrl, options);
  try {
    assert.deepEqual(setups, [[game, options]]);
    assert.equal(game.client.services.roster, game);
    assert.equal(game.client.services.controls, game.client.service('input'));
    const { view } = await game.lookup();
    assert.equal(view, (await game.lookup()).view);
    assert.equal(await view.place({ view, node: (await game.lookup()).node }), true);
  } finally {
    game.client.close();
  }

  const openAll = defineGame({ address: host.connectionUrl, services: { roster } });
  const client = await openAll();
  assert.equal(client.services.roster, client.service('close'));
  client.close();
});

test('setup failures close the connection and incompatible roots explain why', async (t) => {
  const host = await launchFixture({ fixture: 'services', features: [] });
  t.after(() => host.stop());
  for (const [change, reason] of [
    [{ version: '2' }, /Roster.*2.*Roster.*1/],
    [{ requires: ['absent'] }, /absent/],
    [{ label: 'Wrong' }, /Wrong.*close/],
  ]) {
    const open = defineGame({ services: { roster: { ...roster, ...change } }, root: 'roster' });
    await assert.rejects(open(host.connectionUrl), reason);
  }
  for (const setup of [
    () => {
      throw new Error('sync');
    },
    async () => {
      throw new Error('async');
    },
  ]) {
    const closed = Promise.withResolvers();
    const open = defineGame({
      services: { roster },
      root: 'roster',
      setup(game) {
        game.client.once('close', closed.resolve);
        return setup();
      },
    });
    await assert.rejects(open(host.connectionUrl), /sync/);
    await closed.promise;
  }
});

test('a generated root refuses a changed signature without invoking it', async (t) => {
  const host = await launchFixture({ fixture: 'services', features: [] });
  t.after(() => host.stop());
  const open = defineGame({
    services: { roster: { ...roster, requires: ['reset'], signatures: { reset: null } } },
    root: 'roster',
  });
  await assert.rejects(open(host.connectionUrl), /incompatible signature for reset/);
});
