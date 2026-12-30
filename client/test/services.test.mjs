import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connect } from '../../addons/stagehand/client.mjs';
import { launchFixture } from './fixture.mjs';

const services = {
  roster: {
    label: 'close',
    contract: 'Roster',
    version: '1',
    requires: ['lookup'],
    bind: (remote, descriptor) => ({
      remote,
      lookup: () => remote.invoke('lookup'),
      reset: descriptor.operations.includes('reset') ? () => remote.invoke('reset') : undefined,
    }),
  },
  Placement: {
    version: '1',
    requires: ['place'],
    bind: (remote) => ({
      remote,
      place: (node) => remote.invoke('place', { node, view: remote }),
      placed: () => remote.condition('placed'),
    }),
  },
};

async function start(t, features = []) {
  const fixture = await launchFixture({
    fixture: 'services',
    features,
    enabled: features,
    strictDeclarations: true,
  });
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.close();
    await fixture.stop();
  });
  return async (bindings = services, WebSocket) => {
    const game = await connect(fixture.connectionUrl, { services: bindings, WebSocket });
    clients.push(game);
    return game;
  };
}

test('service-only hosts return live unlisted bindings distinct from their owner', async (t) => {
  const open = await start(t);
  const a = await open();
  const b = await open();
  const roster = a.services.roster.remote;
  assert.equal(a.service('close'), roster);
  assert.equal(a.services.Placement, undefined);
  assert.equal(typeof a.close, 'function');
  assert.equal(a.input, undefined);
  assert.equal(a.scene, undefined);
  const { view, node } = await roster.invoke('lookup');
  assert.notEqual(node.id, roster.id);
  assert.notEqual(node.id, view.remote.id);
  assert.equal(view, (await roster.invoke('lookup')).view);
  assert.equal(a.service('placement'), undefined);
  assert.ok(!(await b.listServices()).some((d) => d.id === view.remote.id));
  const notifications = [];
  b.on('notification', (item) => notifications.push(item));
  const events = [];
  const stop = await roster.subscribe('changed', (event) => events.push(event.value));
  assert.equal(await view.place(node), true);
  await stop();
  assert.deepEqual(events, [true]);
  assert.equal((await roster.invoke('lookup')).mine, true);
  await a.services.roster.reset();
  assert.equal(view.remote.active, false);
  await assert.rejects(view.place(node), { code: -32004 });
  const next = (await roster.invoke('lookup')).view;
  assert.notEqual(next, view);
  assert.equal((await b.services.roster.lookup()).mine, false);
  assert.deepEqual(notifications, []);
});

test('a batch returning then retiring a service cannot revive its binding', async (t) => {
  class BatchSocket extends WebSocket {
    #batch = [];
    send(message) {
      this.#batch.push(JSON.parse(message));
      if (this.#batch.length === 1) {
        queueMicrotask(() => super.send(JSON.stringify(this.#batch.splice(0))));
      }
    }
  }

  const open = await start(t);
  const game = await open(services, BatchSocket);
  const { lookup, reset } = game.services.roster;
  const { view } = await lookup();
  const [again] = await Promise.all([lookup(), reset()]);
  const next = await lookup();
  assert.equal(again.view, view);
  assert.equal(view.remote.active, false);
  assert.notEqual(next.view, view);
  assert.equal(next.view.remote.active, true);
});

test('service predicates follow a specific lifetime even when the name is reused', async (t) => {
  const game = await (await start(t, ['conditions']))();
  const roster = game.services.roster.remote;
  const { view, node } = await roster.invoke('lookup');
  const pending = await game.startWaitUntil({ until: view.placed(), maxSimulationSeconds: 1 });
  await roster.invoke('reset');
  assert.equal((await pending.finished).reason, 'predicate_failed');
  const next = (await roster.invoke('lookup')).view;
  await next.place(node);
  const result = await game.waitUntil({ until: next.placed(), maxSimulationSeconds: 1 });
  assert.equal(result.reason, 'condition_matched');
});

test('contract mismatch leaves generic discovery usable', async (t) => {
  const open = await start(t);
  for (const change of [{ version: '2' }, { requires: ['fly'] }]) {
    const game = await open({ Placement: { ...services.Placement, ...change } });
    const { view } = await game.service('close').invoke('lookup');
    assert.equal(view.placed, undefined);
    assert.equal(typeof view.place, 'function');
    assert.deepEqual((await view.describe()).operations, ['place']);
  }
});

test('observation waits need no tools and return the matching snapshot', async (t) => {
  const game = await (await start(t))();
  const roster = game.services.roster.remote;
  const { view, node } = await roster.invoke('lookup');
  const pending = roster.waitFor((state) => state.placed);
  await view.place(node);
  assert.deepEqual(await pending, { placed: true });
  assert.deepEqual(await roster.waitFor((state) => state.placed), { placed: true });
  const watching = view.remote.waitFor(async (state) => !state.placed);
  const removed = assert.rejects(watching, /endpoint was removed/);
  await game.services.roster.reset();
  await removed;
  const controller = new AbortController();
  const stop = roster.waitFor(() => false, { signal: controller.signal });
  controller.abort();
  await assert.rejects(stop, { name: 'AbortError' });
});

test('scene shortcuts use unique matches and normal routed input', async (t) => {
  const fixture = await launchFixture({ features: ['scene', 'input', 'object.read'] });
  const game = await connect(fixture.connectionUrl);
  t.after(async () => {
    game.close();
    await fixture.stop();
  });
  assert.equal(await game.scene.find({ name: 'missing' }), null);
  await assert.rejects(game.scene.one({ name: 'missing' }), /No matching/);
  await assert.rejects(game.scene.one({ class: 'Button' }), /Multiple/);
  assert.ok((await game.scene.all({ class: 'Button' })).length > 1);
  const button = await game.scene.one({ name: 'ClickTarget' });
  await button.click();
  assert.equal(await (await game.scene.current()).scene.get('clicks'), 1);
  assert.equal(game.input.holdUntil, undefined);
});

test('a nested debug autoload serves local tools only in a debug build', async (t) => {
  const fixture = await launchFixture({ fixture: 'debug', token: '' });
  t.after(fixture.stop);
  if (process.env.STAGEHAND_RELEASE) {
    assert.equal(new URL(fixture.url).port, '0');
    assert.doesNotMatch(fixture.output(), /STAGEHAND_READY http/);
    return;
  }
  const game = await connect(fixture.url);
  t.after(() => game.close());
  assert.equal(
    await game.script.evaluate({
      source: 'extends RefCounted\nfunc evaluate(_bindings: Dictionary):\n\treturn 6 * 7',
    }),
    42,
  );
  assert.equal(
    await (await game.scene.one({ name: 'DebuggerBridge' })).get('name'),
    'DebuggerBridge',
  );
  assert.match(await (await fetch(fixture.url)).text(), /client.mjs/);
});

test('a game service and a tool can share a label', async (t) => {
  const game = await (await start(t, ['input']))();
  assert.equal((await game.service('input').describe()).contract, 'GameControls');
  assert.notEqual(game.service('input').id, game.input.id);
  assert.ok(Array.isArray((await game.input.actions()).actions));
});
