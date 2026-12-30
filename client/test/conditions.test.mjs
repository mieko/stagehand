import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connect, gdPredicate } from '../../addons/stagehand/client.mjs';
import { launchFixture } from './fixture.mjs';

async function open(t, features, enabled) {
  const fixture = await launchFixture({
    features,
    enabled: enabled ?? features,
    strictDeclarations: true,
  });
  t.after(() => fixture.stop());
  const client = await connect(fixture.connectionUrl);
  t.after(() => client.close());
  return client;
}

const seconds = { max_simulation_seconds: 2 };
const walked = { until: { name: 'walked' }, ...seconds };
const key = { key: 'W', physical: true };

test('named conditions work without generic reads, input or script', async (t) => {
  const game = await open(t, ['conditions']);
  const conditions = game.conditions;
  const probe = game.service('A');
  const info = (await conditions.observe()).value;
  assert.ok(info.names.includes('counted'));
  assert.equal(info.property, false);
  assert.equal(info.script, false);
  const counted = { until: { name: 'counted' }, ...seconds };
  const pending = await game.startWaitUntil(counted);
  assert.equal((await pending.getStatus()).status, 'running');
  await probe.invoke('increment', { amount: 1 });
  const result = await pending.finished;
  assert.equal(result.reason, 'condition_matched');
  assert.equal(result.condition.value, 1);
  assert.equal((await pending.getStatus()).status, 'completed');
  assert.equal((await game.waitUntil(counted)).condition.simulation_seconds, 0);
  for (const params of [
    { until: { name: 'not_registered' } },
    { until: { object: probe, property: 'count', equals: 1 } },
    { ...gdPredicate('true') },
    { ...counted, hold: [key] },
    { ...counted, response: { ticks: 1 } },
  ])
    await assert.rejects(game.waitUntil({ ...seconds, ...params }), { code: -32602 });
});

test('bounded waits cancel, expire and free the slot without claiming input', async (t) => {
  const game = await open(t, ['conditions', 'input']);
  const input = game.input;
  const ticket = await game.startWaitUntil(walked);
  await assert.rejects(game.startWaitUntil(walked), { code: -32010 });
  await ticket.cancel();
  assert.equal((await ticket.finished).reason, 'requested');
  const expired = await game.waitUntil({ ...walked, max_simulation_seconds: 0.001 });
  assert.equal(expired.reason, 'simulation_time_limit');
  assert.equal(expired.condition.matched, false);
  assert.equal((await game.waitUntil({ ...walked, max_wall_ms: 45 })).reason, 'wall_time_budget');
  const watcher = await game.startWaitUntil(walked);
  const hold = await input.holdUntil({ ...walked, hold: [key] });
  assert.equal(hold.applied_ticks, 2);
  assert.equal((await watcher.finished).reason, 'condition_matched');
  assert.deepEqual((await input.observe()).value.held_inputs, []);
});

test('restricted property hold releases and starts the response at the exact matching tick', async (t) => {
  const game = await open(t, ['conditions', 'scene', 'object.read', 'input']);
  const { scene } = await game.scene.current();
  const input = game.input;
  const params = {
    until: { object: scene, property: 'input_ticks', equals: 3 },
    hold: [key],
    ...seconds,
  };
  for (const invalid of [
    { ...gdPredicate('true'), until: params.until },
    { ...gdPredicate('true'), until: undefined },
    { until: { ...params.until, property: 'no_such_property' } },
    { until: { ...params.until, equals: [] } },
    { until: { ...params.until, name: 'walked' } },
  ])
    await assert.rejects(input.holdUntil({ ...params, ...invalid }), { code: -32602 });
  assert.equal(await scene.get('input_ticks'), 0);
  const result = await input.holdUntil({
    ...params,
    response: {
      ticks: 2,
      events: [{ at_tick: 0, pressed: true, input: { key: 'S', physical: true } }],
    },
  });
  assert.equal(result.condition.value, 3);
  assert.equal(result.applied_ticks, 5);
  assert.equal(result.response_ticks, 2);
  assert.equal(await scene.get('input_ticks'), 3);
  assert.equal(await scene.get('back_ticks'), 2);
  assert.equal((await input.holdUntil(params)).applied_ticks, 0);
  assert.equal((await game.waitUntil({ until: params.until, ...seconds })).condition.value, 3);
  assert.deepEqual((await input.observe()).value.held_inputs, []);
});

test('a lost property target fails the hold and releases the keyboard', async (t) => {
  const game = await open(t, ['conditions', 'input', 'object.read', 'scene']);
  const target = await game.scene.one({ name: 'B' });
  const input = game.input;
  const action = await input.startHoldUntil({
    until: { object: target, property: 'count', equals: 8 },
    hold: [key],
    ...seconds,
  });
  await game.service('B').invoke('remove');
  const result = await action.finished;
  assert.equal(result.reason, 'predicate_failed');
  assert.deepEqual((await input.observe()).value.held_inputs, []);
});

test('scripted waits support expression bindings without Input or Object', async (t) => {
  const game = await open(t, undefined, ['conditions', 'script']);
  const observed = gdPredicate({ value: 'amount + 1', matched: 'value == 4' }, { amount: 3 });
  const match = await game.waitUntil({ ...observed, ...seconds });
  assert.equal(match.condition.value, 4);
  assert.equal(match.reason, 'condition_matched');
  assert.equal(game.input, undefined);
});

test('a second observer cannot cancel the first wait and survives its disconnect', async (t) => {
  const fixture = await launchFixture({ features: ['conditions'], enabled: ['conditions'] });
  const a = await connect(fixture.connectionUrl);
  const b = await connect(fixture.connectionUrl);
  t.after(async () => {
    a.close();
    b.close();
    await fixture.stop();
  });
  const pending = await a.startWaitUntil(walked);
  const other = await b.startWaitUntil({ ...seconds, until: { name: 'counted' } });
  await assert.rejects(b.conditions.cancel({ action: pending.id }), {
    code: -32004,
  });
  const disconnected = assert.rejects(pending.finished, /closed/);
  a.close();
  await disconnected;
  await b.service('A').invoke('increment');
  assert.equal((await other.finished).reason, 'condition_matched');
});

test('pause suspends sampling but not the wall deadline', async (t) => {
  const game = await open(t, undefined, [
    'conditions',
    'scene',
    'object.read',
    'object.call',
    'object.write',
  ]);
  const { scene } = await game.scene.current();
  const tree = await scene.call('get_tree');
  await tree.set('paused', true);
  try {
    const expired = await game.waitUntil({
      until: { object: tree, property: 'paused', equals: true },
      ...seconds,
      max_wall_ms: 75,
    });
    assert.equal(expired.reason, 'wall_time_budget');
    assert.equal(expired.condition, null);
    assert.equal(expired.simulation_seconds, 0);
  } finally {
    await tree.set('paused', false);
  }
});

test('a restricted hold never starts on immediate match and releases on expiry and cancellation', async (t) => {
  const game = await open(t, ['input', 'object.read', 'conditions', 'scene']);
  const input = game.input;
  const { scene } = await game.scene.current();
  const ticks = (n) => ({ object: scene, property: 'input_ticks', equals: n });
  const params = { until: ticks(10000), hold: [key], ...seconds };
  const events = await scene.get('event_count');
  assert.equal((await input.holdUntil({ ...params, until: ticks(0) })).applied_ticks, 0);
  assert.equal(await scene.get('event_count'), events);
  assert.equal(
    (await input.holdUntil({ ...params, max_simulation_seconds: 0.001 })).reason,
    'simulation_time_limit',
  );
  const pending = await input.startHoldUntil(params);
  assert.equal((await game.waitUntil(walked)).reason, 'condition_matched');
  await pending.cancel();
  assert.equal((await pending.finished).status, 'cancelled');
  assert.deepEqual((await input.observe()).value.held_inputs, []);
  assert.equal(
    (
      await game.waitUntil({
        until: { object: scene, property: 'forward_held', equals: false },
        ...seconds,
      })
    ).reason,
    'condition_matched',
  );
});
