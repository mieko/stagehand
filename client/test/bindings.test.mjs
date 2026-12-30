import { EventEmitter } from 'node:events';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, RemoteService, Screen } from '../../addons/stagehand/client.mjs';
import { launchFixture } from './fixture.mjs';

let fixture;

before(
  async () => {
    fixture = await launchFixture();
  },
  { timeout: 40_000 },
);

after(async () => {
  await fixture?.stop();
});

test('large screenshots on one connection finish before the next capture starts', async () => {
  let current;
  const client = {
    async request(_method, { operation: method, params }) {
      if (method === 'capture') {
        current = params.viewport;
        return { capture: current, byte_length: 2 };
      }

      assert.equal(method, 'capture_chunk');
      assert.equal(params.capture, current);
      const bytes = Buffer.from(current);
      return {
        base64: bytes.subarray(params.offset, params.offset + 1).toString('base64'),
        next_offset: params.offset + 1,
      };
    },
  };

  const firstScreen = new Screen(client, 'screen');
  const secondScreen = new Screen(client, 'screen');
  const captures = await Promise.all([
    firstScreen.capture({ viewport: 'ab' }),
    secondScreen.capture({ viewport: 'cd' }),
  ]);
  assert.deepEqual(
    captures.map(({ image }) => image.toString()),
    ['ab', 'cd'],
  );
});

test('tool identity comes from the host and generic lookup stays independent of bindings', async (t) => {
  const game = await connect(fixture.connectionUrl, {
    services: {
      probe: {
        label: 'A',
        version: '1',
        requires: ['echo'],
        bind: (remote) => ({ echo: (value) => remote.invoke('echo', { value }) }),
      },
    },
  });
  t.after(() => game.close());
  const a = game.service('A');
  const view = game.services.probe;
  assert.ok(a instanceof RemoteService);
  assert.equal(typeof a.invoke, 'function');
  assert.equal(await view.echo([[view]]).then((result) => result[0][0]), view);
  assert.equal(await view.echo(a), view);
  const native = (await a.observe()).value.self;
  assert.notEqual(a.id, native.id);
  assert.equal(await native.get('name'), 'A');
  assert.equal(native.invoke, undefined);
  assert.equal(a.get, undefined);
  await assert.rejects(game.object.invoke('inspect', { target: a }), { code: -32602 });
  for (const d of await game.listServices()) {
    if (d.tool) assert.equal(game.serviceById(d.id), game[d.label]);
  }
  const received = [];
  const stop = await native.subscribe('native_changed', (event) => received.push(event.value));
  await a.invoke('emit_native', { value: 17 });
  await stop();
  assert.deepEqual(received, [[17]]);
  await a.invoke('remove');
  await game.listServices();
  assert.equal(game.services.probe, undefined);
  assert.equal(a.active, false);
  await assert.rejects(view.echo(1), { code: -32004 });
  await assert.rejects(native.get('name'), { code: -32004 });
});

test('binding errors do not compromise the connection or another live instance', async (t) => {
  for (const bind of [
    () => 4,
    async () => ({}),
    () => {
      throw new Error('binding failed');
    },
  ]) {
    const game = await connect(fixture.connectionUrl, {
      services: { B: { label: 'B', contract: 'probe', version: '1', requires: [], bind } },
    });
    t.after(() => game.close());
    assert.throws(() => game.services.B, /synchronously|binding failed/);
    assert.equal(await game.service('B').invoke('echo', { value: 3 }), 3);
  }
});

test('new features do not widen an existing restricted selection in the full addon', async (t) => {
  for (const features of [undefined, ['object.read', 'scene', 'input', 'record.properties']]) {
    const enabled = ['object.read', 'scene', 'input', 'record.properties'];
    const host = await launchFixture({ features, enabled });
    const game = await connect(host.connectionUrl);
    t.after(async () => {
      game.close();
      await host.stop();
    });
    const button = await game.scene.one({ name: 'ClickTarget' });
    assert.equal(await button.get('text'), 'Click');
    await button.click();
    const { scene } = await game.scene.current();
    await game.input.tap({ action: 'move_forward' });
    assert.equal(await scene.get('input_ticks'), 1);
    assert.equal((await game.input.observe()).value.held_inputs.length, 0);
    await assert.rejects(game.object.invoke('call', { target: button, method: 'hide' }), {
      code: -32601,
    });
    await assert.rejects(
      game.object.invoke('set', { target: button, property: 'text', value: '' }),
      { code: -32601 },
    );
    await assert.rejects(game.recorder.inspect({ object: button, method: 'hide' }), {
      code: -32602,
    });
    await assert.rejects(
      button.subscribe('pressed', () => {}),
      { code: -32602 },
    );
  }
});

test('aborting before subscription acknowledgement never sends the operation', async () => {
  const service = new RemoteService(new EventEmitter(), 'game');
  const ack = Promise.withResolvers();
  const abort = new AbortController();
  let sent = 0,
    removed = 0;
  service.subscribe = () => ack.promise;
  service.invoke = async () => {
    sent++;
  };
  const pending = service.perform('play', {}, { signal: abort.signal });
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  ack.resolve(async () => {
    removed++;
  });
  await ack.promise;
  assert.equal(sent, 0);
  assert.equal(removed, 1);
});
