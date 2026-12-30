import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from '../../addons/stagehand/client.mjs';
import { launchFixture } from './fixture.mjs';

// Godot Error values; setup is a local game API, not a JSON-RPC error.
const OK = 0;
const ALREADY_IN_USE = 22;
const INVALID_PARAMETER = 31;

test('invalid feature setup installs nothing and can be corrected and retried', async () => {
  const fixture = await launchFixture({ enabled: null });
  const game = await connect(fixture.connectionUrl);

  try {
    const setup = game.service('A');
    const invalid = await setup.invoke('configure_features', { names: ['object.read', 'Scrip'] });

    assert.equal(invalid, INVALID_PARAMETER);
    assert.equal(game.object, undefined);
    assert.equal(game.script, undefined);

    const before = await setup.invoke('configuration');

    assert.equal(before.configured, false);
    assert.deepEqual(before.selected, []);
    assert.ok(before.available.includes('script'));

    const corrected = await setup.invoke('configure_features', {
      names: ['script', 'input', 'input', 'conditions'],
    });
    const configured = await setup.invoke('configuration');

    assert.equal(corrected, OK);
    assert.equal(configured.configured, true);
    assert.deepEqual(configured.selected, ['input', 'script', 'conditions']);
    assert.ok((await game.input.describe()).operations.includes('hold_until'));

    const repeated = await setup.invoke('configure_features', { names: ['object.read'] });

    assert.equal(repeated, ALREADY_IN_USE);
    assert.equal(game.object, undefined);
    assert.deepEqual(await setup.invoke('configuration'), configured);
  } finally {
    game.close();
    await fixture.stop();
  }
});

test('an explicit empty setup is configured and query results are independent copies', async () => {
  const fixture = await launchFixture({ enabled: null });
  const game = await connect(fixture.connectionUrl);

  try {
    const setup = game.service('A');

    assert.equal(await setup.invoke('configure_features', { names: [] }), OK);

    const original = await setup.invoke('configuration');
    const changedCopy = await setup.invoke('configuration', { mutate_copy: true });

    assert.equal(original.configured, true);
    assert.deepEqual(original.selected, []);
    assert.deepEqual(original.available, [
      'runtime',
      'scene',
      'object.read',
      'object.write',
      'object.call',
      'object.signals',
      'screen',
      'input',
      'script',
      'conditions',
      'record.properties',
      'record.methods',
    ]);
    assert.deepEqual(changedCopy.available, []);
    assert.deepEqual(changedCopy.selected, ['Changed copy']);
    assert.deepEqual(await setup.invoke('configuration'), original);
    assert.equal(await setup.invoke('configure_features', { names: [] }), ALREADY_IN_USE);
  } finally {
    game.close();
    await fixture.stop();
  }
});
