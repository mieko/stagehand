import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from '../../addons/stagehand/client.mjs';
import { launchFixture } from './fixture.mjs';

test('default feature installation includes Script and conditional Input', async () => {
  const fixture = await launchFixture();
  const game = await connect(fixture.connectionUrl);

  try {
    const script = game.script;
    const input = game.input;
    const source = `extends RefCounted

func evaluate(_bindings: Dictionary) -> int:
    return 42
`;

    assert.equal(await script.invoke('evaluate', { source }), 42);
    assert.ok((await input.describe()).operations.includes('holdUntil'));
  } finally {
    game.close();
    await fixture.stop();
  }
});

test('tree queries page through native matches and runtime metadata identifies the engine', async () => {
  const fixture = await launchFixture();
  const game = await connect(fixture.connectionUrl);

  try {
    const tree = game.scene;
    const runtime = game.runtime;
    const { scene } = await tree.current();
    const all = await tree.query({ root: scene, class: 'Node', limit: 1000 });
    const first = await tree.query({ root: scene, class: 'Node', limit: 2 });
    const next = await tree.query({ root: scene, class: 'Node', offset: 2, limit: 2 });
    const end = await tree.query({ root: scene, class: 'Node', offset: all.nodes.length });

    assert.ok(all.nodes.length > 4);
    assert.equal(all.more, false);
    assert.deepEqual(
      first.nodes.map((n) => n.node.id),
      all.nodes.slice(0, 2).map((n) => n.node.id),
    );
    assert.deepEqual(
      next.nodes.map((n) => n.node.id),
      all.nodes.slice(2, 4).map((n) => n.node.id),
    );
    assert.equal(first.more, true);
    assert.deepEqual(end, { nodes: [], more: false });
    const filtered = await tree.query({ root: scene, name: 'Capsule', offset: 0, limit: 1 });
    const filteredEnd = await tree.query({ root: scene, name: 'Capsule', offset: 1, limit: 1 });

    assert.equal(filtered.nodes[0].name, 'Capsule');
    assert.equal(filtered.more, false);
    assert.deepEqual(filteredEnd, { nodes: [], more: false });
    await assert.rejects(tree.query({ offset: -1 }), { code: -32602 });

    const info = await runtime.info();
    assert.equal(info.engine.name, 'Godot');
    assert.equal(typeof info.engine.major, 'number');
    assert.equal(typeof info.saveDirectory, 'string');
    assert.equal(info.physicsTicksPerSecond, game.session.physicsTicksPerSecond);
    assert.equal(typeof info.timeScale, 'number');
  } finally {
    game.close();
    await fixture.stop();
  }
});

test('facade-only configuration refuses undeclared signals through raw RPC', async () => {
  const fixture = await launchFixture({ enabled: [] });
  const game = await connect(fixture.connectionUrl);

  try {
    const b = game.service('B');
    await assert.rejects(game.request('events.subscribe', { subscription: 'denied', id: b.id, event: 'native_changed' }), {
      code: -32602,
    });
    assert.equal(game.object, undefined);
    assert.ok((await game.listServices()).some((root) => root.id === b.id));
    await assert.rejects(b.invoke('get_tree'), { code: -32601 });
  } finally {
    game.close();
    await fixture.stop();
  }
});

test('declared native signals and published events work without Object', async () => {
  const fixture = await launchFixture({ enabled: [] });
  const game = await connect(fixture.connectionUrl);
  const observer = await connect(fixture.connectionUrl);
  const a = game.service('A');
  const watched = observer.service('A');
  const native = [];
  const observed = [];
  const published = [];
  const stopNative = await a.subscribe('native_changed', ({ value }) => native.push(value));
  const stopObserved = await watched.subscribe('native_changed', ({ value }) =>
    observed.push(value),
  );
  const stopPublished = await a.subscribe('changed', ({ value }) => published.push(value));

  try {
    await a.invoke('emit_native', { value: 7 });
    await a.invoke('increment', { amount: 3 });

    assert.deepEqual(native, [[7]]);
    assert.deepEqual(published, [3]);
    // A response on the observer's connection follows its queued native event.
    await watched.observe();
    assert.deepEqual(observed, [[7]]);
    await assert.rejects(
      a.subscribe('native_empty', () => {}),
      { code: -32602 },
    );

    await stopNative();
    await a.invoke('emit_native', { value: 8 });
    await watched.observe();

    assert.deepEqual(native, [[7]]);
    assert.deepEqual(observed, [[7], [8]]);
  } finally {
    await stopObserved();
    await stopPublished();
    observer.close();
    game.close();
    await fixture.stop();
  }
});

test('Object enables arbitrary native signals on unlisted references', async () => {
  const fixture = await launchFixture({ enabled: ['scene', 'object.call', 'object.signals'] });
  const game = await connect(fixture.connectionUrl);
  let stop;

  try {
    const tree = await (await game.scene.current()).root.call('get_tree');
    const frames = [];
    let resolve;
    const arrived = new Promise((done) => {
      resolve = done;
    });
    stop = await tree.subscribe('physics_frame', ({ value }) => {
      frames.push(value);
      resolve();
    });

    await arrived;

    assert.deepEqual(frames[0], []);
    assert.ok(!(await game.listServices()).some((root) => root.id === tree.id));
    assert.equal(game.script, undefined);
  } finally {
    await stop?.();
    game.close();
    await fixture.stop();
  }
});
