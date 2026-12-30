import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildStagehand } from '../../tools/restrict.mjs';
import { connect } from '../../addons/stagehand/client.mjs';
import { launchFixture } from './fixture.mjs';

const interactive = ['scene', 'object.read', 'screen', 'input', 'conditions', 'record.properties'];

async function restricted(t, features, enabled) {
  const fixture = await launchFixture({ features, enabled, strictDeclarations: true });
  let game;
  t.after(async () => {
    game?.close();
    await fixture.stop();
  });
  game = await connect(fixture.connectionUrl);
  return game;
}

test('restricted addon discovers and clicks through the GUI without exposing a debugger', async (t) => {
  const game = await restricted(t, interactive);
  const setup = game.service('A');
  const config = await setup.invoke('configuration');
  assert.deepEqual(config.available, interactive);
  assert.equal(game.script, undefined);
  const tree = game.scene;
  const { scene } = await tree.current();
  const { node } = (await tree.query({ name: 'ClickTarget' })).nodes[0];
  assert.equal((await node.inspect()).class, 'Button');
  assert.equal(await node.get('text'), 'Click');
  assert.equal(await (await scene.get('capsule')).get('name'), 'Capsule');
  assert.equal(node.set, undefined);
  assert.equal(node.call, undefined);
  const access = game.object;
  assert.equal(access.set, undefined);
  assert.equal(access.call, undefined);
  await assert.rejects(access.invoke('set', { target: node, property: 'text', value: 'Changed' }), {
    code: -32601,
  });
  await assert.rejects(access.invoke('call', { target: node, method: 'hide', args: [] }), {
    code: -32601,
  });
  await assert.rejects(
    node.subscribe('pressed', () => {}),
    { code: -32602 },
  );
  const recorder = game.recorder;
  assert.equal((await recorder.inspect({ object: node, property: 'text' })).value, 'Click');
  await assert.rejects(recorder.inspect({ object: node, method: 'hide' }), { code: -32602 });
  await assert.rejects(recorder.record({ tracks: [{ object: node, method: 'hide' }] }), {
    code: -32602,
  });
  await assert.rejects(recorder.inspect({ source: 'pass' }), { code: -32602 });
  const input = game.input;
  await assert.rejects(
    input.invoke('holdUntil', { source: 'pass', hold: [{ key: 'W' }], maxSimulationSeconds: 1 }),
    { code: -32602 },
  );
  assert.equal((await game.screen.dimensions()).logicalSize.type, 'Vector2');
  await input.press({ key: 'A' });
  await input.press({ button: 'left' });
  await assert.rejects(node.click(), { code: -32030 });
  await input.release({ button: 'left' });
  await input.release({ key: 'A' });
  await node.click();
  assert.equal(await scene.get('clicks'), 1);
  assert.equal(await scene.get('mouse_held'), false);
  assert.deepEqual((await input.observe()).value.heldInputs, []);
  const panel = (await tree.query({ name: 'Panel' })).nodes[0].node;
  await assert.rejects(panel.click(), { code: -32602 });
});

test('scene rows include requested values without changing matches or requiring calls', async (t) => {
  const { scene } = await restricted(t, ['scene', 'object.read']);
  const buttons = { class: 'Button' };
  const { nodes } = await scene.query(buttons);
  assert.ok(nodes.every((row) => !('text' in row)));

  const include = ['text', 'disabled', 'visible', 'visibleInTree'];
  const result = await scene.query({ ...buttons, include });
  assert.deepEqual(result.nodes.map((row) => row.path), nodes.map((row) => row.path));
  const hidden = result.nodes.find((row) => row.name === 'HiddenPlay');
  assert.equal(hidden.text, 'Play');
  assert.equal(hidden.visible, true);
  assert.equal(hidden.visibleInTree, false);
  assert.equal(hidden.disabled, false);
  assert.equal(hidden.node.call, undefined);
  assert.equal(result.nodes.find((row) => row.name === 'Disabled').disabled, true);
  assert.equal(result.nodes.find((row) => row.name === 'Behind').visibleInTree, true);

  const { nodes: [mesh] } = await scene.query({ name: 'HiddenMesh', include });
  assert.equal(mesh.visible, true);
  assert.equal(mesh.visibleInTree, false);
  assert.ok(!('text' in mesh));

  const { nodes: [root] } = await scene.query({ name: 'Fixture', include: [...include, 'visible_in_tree'] });
  assert.ok(!('visibleInTree' in root));
  assert.equal(root.visible_in_tree, 'hidden');
  assert.equal(await root.node.get('visible_in_tree'), 'hidden');

  const page = await scene.query({ ...buttons, include, offset: 1, limit: 1 });
  assert.equal(page.more, true);
  assert.equal(page.nodes.length, 1);
  assert.equal(page.nodes[0].node.id, nodes[1].node.id);
  assert.equal(page.nodes[0].text, await nodes[1].node.get('text'));

  for (const invalid of ['text', [false], ['$ref']])
    await assert.rejects(scene.query({ ...buttons, include: invalid }), { code: -32602 });
});

test('a structural scene listener cannot request property values', async (t) => {
  const { scene } = await restricted(t, ['scene', 'object.read'], ['scene']);
  for (const include of [['text'], ['visibleInTree']])
    await assert.rejects(scene.invoke('query', { class: 'Button', include }), { code: -32602 });
  const { nodes } = await scene.query({ class: 'Button' });
  assert.ok(nodes.length > 1);
  await assert.rejects(
    scene.one({ class: 'Button' }),
    (error) => nodes.slice(0, 2).every((row) => error.message.includes(row.path)),
  );
});

test('build selection caps runtime selection and preserves registered operations', async (t) => {
  const game = await restricted(t, ['input', 'screen'], null);
  const setup = game.service('A');
  assert.equal(await setup.invoke('configure_features', { names: ['input', 'script'] }), 31);
  assert.equal(game.input, undefined);
  assert.equal(await setup.invoke('configure_features', { names: ['input'] }), 0);
  assert.equal(game.screen, undefined);
  assert.equal(await setup.invoke('increment', { amount: 3 }), 3);
  const input = game.input;
  await input.press({ key: 'W' });
  await input.release({ key: 'W' });
});

test('click uses the native hit target and keyboard events edit the focused control', async (t) => {
  const game = await restricted(t, ['object.read', 'scene', 'input']);
  const tree = game.scene;
  const find = async (name) => (await tree.query({ name })).nodes[0].node;
  const input = game.input;
  const { scene } = await tree.current();
  await assert.rejects((await find('Disabled')).click(), { code: -32602 });
  await assert.rejects((await find('Behind')).click(), { code: -32602 });
  assert.equal(await scene.get('mouse_held'), false);
  assert.equal(await scene.get('clicks'), 0);
  await (await find('Cover')).click();
  assert.equal(await scene.get('clicks'), 1);
  const field = await find('Typing');
  await field.click();
  await input.press({ key: 'A', text: 'a' });
  await input.release({ key: 'A' });
  assert.equal(await field.get('text'), 'a');
  await input.press({ key: 'Backspace' });
  await input.release({ key: 'Backspace' });
  assert.equal(await field.get('text'), '');
  await assert.rejects(input.press({ key: 'A', text: 'abc' }), { code: -32602 });
});

test('restricted input follows named actions across a player remap', async (t) => {
  const game = await restricted(t, interactive);
  const input = game.input;
  const { scene } = await game.scene.current();
  const forward = { action: 'move_forward' };
  const physicalW = { key: 'W', physical: true };
  const move = async (descriptor) => {
    await input.sequence({
      ticks: 2,
      events: [{ atTick: 0, pressed: true, input: descriptor }],
    });
    return scene.get('input_ticks');
  };

  assert.equal(await move(physicalW), 2);
  assert.equal(await move(forward), 4);
  await game.service('A').invoke('remap_forward');
  assert.equal(await move(physicalW), 4);
  assert.equal(await move(forward), 6);
  const result = await input.holdUntil({
    hold: [forward],
    until: { object: scene, property: 'input_ticks', equals: 9 },
    maxSimulationSeconds: 1,
  });
  assert.equal(result.appliedTicks, 3);
  assert.equal(await scene.get('input_ticks'), 9);

  await input.press({ action: 'jump' });
  assert.ok((await input.observe()).value.pressedActions.some((a) => a.action === 'jump'));
  await input.release({ action: 'jump' });
  await assert.rejects(input.press({ action: 'unknown_action' }), { code: -32602 });
  assert.deepEqual((await input.observe()).value.heldInputs, []);
});

test('restricted distributions physically exclude dynamic code and reflected invocation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'stagehand-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const addon = join(root, 'addon');
  await assert.rejects(
    buildStagehand({ output: addon, features: ['script'] }),
    /Unknown restricted feature/,
  );
  await buildStagehand({ output: addon, features: interactive });
  await assert.rejects(buildStagehand({ output: addon, features: ['screen'] }), { code: 'EEXIST' });

  assert.deepEqual(
    await readFile(join(addon, 'LICENSE')),
    await readFile(new URL('../../LICENSE', import.meta.url)),
  );
  const files = await readdir(addon);
  for (const name of ['script', 'compat43_signals', 'method_reader', 'object_access', 'runtime']) {
    assert.ok(!files.includes(name + '.gd'));
  }
  for (const name of files.filter((name) => name.endsWith('.gd'))) {
    const source = await readFile(join(addon, name), 'utf8');
    const dispatch = 'return _callback.callv(args)';
    if (name === 'operation.gd') {
      assert.match(source, /var _callback: Callable\b/);
      assert.ok(source.includes(dispatch));
    }
    const checked = name === 'operation.gd' ? source.replace(dispatch, '') : source;
    assert.doesNotMatch(checked, /GDScript\.new\(|\.source_code\s*=|\.callv\(|\bload\(/, name);
  }
});

test('service-only build can still publish declared events', async (t) => {
  const game = await restricted(t, []);
  const setup = game.service('A');
  const values = [];
  const stop = await setup.subscribe('native_changed', ({ value }) => values.push(value));
  await setup.invoke('emit_native', { value: 19 });
  await stop();
  assert.deepEqual(values, [[19]]);
  assert.deepEqual((await setup.invoke('configuration')).available, []);
});
