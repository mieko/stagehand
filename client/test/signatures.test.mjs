import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateBindings } from '../../tools/types.mjs';
import { connect, StagehandClient, serviceMethods } from '../../addons/stagehand/client.mjs';
import { launchFixture } from './fixture.mjs';

async function open(t, features = []) {
  const fixture = await launchFixture({
    fixture: 'signatures',
    features,
    strictDeclarations: true,
  });
  t.after(() => fixture.stop());
  const game = await connect(fixture.connectionUrl);
  t.after(() => game.close());
  return { game, fixture, inventory: game.service('Inventory') };
}

test('a failed reply after execution reports uncertainty without replay', async (t) => {
  const { inventory } = await open(t);
  await assert.rejects(inventory.perform('broken'), { submitted: true, code: -32010 });
  assert.equal(await inventory.invoke('counter'), 1);
});

test('registered signatures work with zero tools', async (t) => {
  const { game, inventory } = await open(t);
  assert.equal(await inventory.equip(2, 'sword'), true);
  assert.equal(await inventory.fraction(3n), 1.5);
  assert.deepEqual(await inventory.values([true, 'ok', null]), [true, 'ok', null]);
  assert.equal(await inventory.drop(2), null);
  await inventory.drop(5, 0);
  assert.equal(await inventory.counter(), 3);
  assert.deepEqual(await inventory.items(['a', 'b']), ['b', 'a']);
  assert.deepEqual(await inventory.packet({ a: 2 }), { a: 2 });
  assert.deepEqual(await inventory.invoke('packet', { payload: { a: 2 } }), { a: 2 });
  for (const value of [false, 0, null, '', 9007199254740993n])
    assert.equal(await inventory.echo(value), value);
  for (const method of ['equip_item', 'queue_free', 'get_script', 'call', 'get_view'])
    await assert.rejects(inventory.invoke(method), { code: -32601 });
  for (const params of [
    { slot: 1.5 },
    { slot: 1e17 },
    { slot: 1, extra: true },
    { count: 5 },
    { slot: '2' },
    { slot: null },
  ])
    await assert.rejects(inventory.invoke('drop', params), { code: -32602 });
  await assert.rejects(inventory.items(['s', 2]), { code: -32602 });
  await assert.rejects(inventory.drop(1, undefined), TypeError);
  await assert.rejects(inventory.drop(1, 2, 3), TypeError);
  assert.equal(await inventory.counter(), 3);
  assert.equal(game.object, undefined);
  assert.equal(game.script, undefined);
});

test('registered handlers keep the actual caller and the original dictionary contract', async (t) => {
  const { inventory, fixture } = await open(t);
  const other = await connect(fixture.connectionUrl);
  t.after(() => other.close());
  assert.equal(await inventory.writerActive(), false);
  assert.deepEqual(await inventory.signed(false), {
    args: { flag: false },
    same: false,
    real: true,
  });
  assert.deepEqual(await inventory.signed(), { args: {}, same: true, real: true });
  await assert.rejects(inventory.invoke('signed', { caller: 'forged' }), { code: -32602 });
  await assert.rejects(inventory.signed(0), { code: -32602 });
  assert.equal(await inventory.counter(), 2);
  assert.deepEqual(await other.service('Inventory').raw({ caller: 'forged' }), {
    args: { caller: 'forged' },
    same: false,
    real: true,
  });
  assert.equal(await inventory.writerActive(), true);
  other.close();
  const deadline = Date.now() + 2000;
  while (await inventory.writerActive()) {
    assert.ok(Date.now() < deadline, 'Disconnected caller still active');
  }
  assert.equal(await inventory.helper(), true);
  await inventory.removeHelper();
  await assert.rejects(inventory.helper(), { code: -32004 });
  assert.equal(await inventory.large(9007199254740993n), 9007199254740993n);
  await assert.rejects(inventory.large(2 ** 53), { code: -32602 });
});

test('reserved and codec names, unlisted methods and public descriptor mutation', async (t) => {
  const { game, inventory } = await open(t);
  assert.equal(await inventory, inventory);
  assert.equal(inventory.toJSON, undefined);
  assert.equal(await inventory.invoke('observe'), 0);
  assert.equal(await inventory.invoke('__proto__'), 0);
  assert.equal(await inventory.$ref('yes'), 'yes');
  assert.equal(await inventory['say-hi'](1), 1);
  const view = await inventory.view();
  assert.equal(view, await inventory.view());
  await assert.rejects(view.invoke('equip', { slot: 2, item: 'sword' }), { code: -32601 });
  assert.equal(game.service('Private'), undefined);
  assert.equal(await view.$dictionary('live'), 'live');
  assert.equal(await inventory.noArgs(), true);
  const info = game.session.services[0].operation_info;
  info.equip.signature.parameters.reverse();
  assert.equal(await inventory.equip(2, 'sword'), true);
  assert.equal(
    (await inventory.describe()).operation_info.equip.signature.parameters[0].name,
    'slot',
  );
  assert.equal(await inventory.equip(2, 'sword'), true);
});

test('bindings from two connections are identical and opt into live signatures', async (t) => {
  const { game, fixture } = await open(t, null);
  const root = await mkdtemp(join(tmpdir(), 'stagehand-generated-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const out = join(root, 'local');
  execFileSync(process.execPath, ['tools/types.mjs', '--out', out], {
    input: fixture.connectionUrl,
  });
  const { js, types } = generateBindings(await game.listServices());
  assert.equal(await readFile(join(out, 'bindings.mjs'), 'utf8'), js);
  assert.equal(await readFile(join(out, 'bindings.d.mts'), 'utf8'), types);
  assert.ok(!js.includes(fixture.token));
  assert.match(types, /"drop"\(slot: number \| bigint, count\?: number \| bigint\): Promise<null>/);
  assert.doesNotMatch(types, /"then"|"__proto__"|"observe"/);
  const { services } = await import(join(out, 'bindings.mjs'));
  const { connect: openGenerated } = await import(join(out, 'client.mjs'));
  const client = await openGenerated(fixture.connectionUrl, { services });
  t.after(() => client.close());
  const api = client.services.inventory;
  assert.equal(api, client.service('Inventory'));
  assert.equal(await api.counter(), 0);
  assert.equal(await api.equip(2, 'sword'), true);
  assert.equal(await api.drop(1), null);
});

test('a typed lookup checks each instance, and changed metadata cannot reorder a call', async () => {
  const socket = new EventTarget();
  const notify = (method, params) =>
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) }));
  const info = {
    signature: {
      parameters: [
        { name: 'x', type: 'int' },
        { name: 'y', type: 'int' },
      ],
      returns: 'void',
    },
  };
  const d = {
    id: 'dev',
    label: 'Map',
    contract: 'Grid',
    version: '1',
    operations: ['place'],
    operation_info: { place: info },
  };
  const client = new StagehandClient(socket, {
    services: {
      Map: { label: 'Map', contract: 'Grid', version: '1', requires: ['place'], signatures: serviceMethods(d) },
    },
  });
  const reversed = structuredClone(d);
  reversed.operation_info.place.signature.parameters.reverse();
  notify('services.added', d);
  const initial = client.services.Map;
  assert.equal(initial, client.service('Map'));
  notify('services.added', reversed);
  await assert.rejects(initial.place(1, 2), /conflicting/);
  assert.equal(client.services.Map, undefined);
  notify('references.retired', d);
  assert.equal(initial.active, false);
  for (const [index, desc] of [
    reversed,
    { ...d, operations: [] },
    { ...d, version: '2' },
    { ...d, operation_info: { place: { signature: {} } } },
  ].entries()) {
    const id = String(index);
    notify('services.added', { ...desc, id });
    assert.equal(client.services.Map, undefined);
    assert.equal(client.service('Map').id, id);
    notify('references.retired', { id });
  }
  notify('services.added', { ...d, id: 'new' });
  assert.equal(client.services.Map.id, 'new');
  assert.deepEqual(
    generateBindings([d, d, { ...d, label: 'tool', tool: true }]),
    generateBindings([]),
  );
});

test('an unreflectable registration fails before publication', async (t) => {
  const fixture = await launchFixture({
    fixture: 'signatures',
    features: [],
    expectedErrors: [/Stagehand Invalid\.bad: Expected a named GDScript/],
  });
  t.after(() => fixture.stop());
  const game = await connect(fixture.connectionUrl);
  t.after(() => game.close());
  assert.equal(await game.service('Inventory').invalid(), true);
  assert.equal(
    (await game.listServices()).some((d) => d.label === 'Invalid'),
    false,
  );
});

test('manual signatures survive Godot dot assignment and StringName keys', async (t) => {
  const { inventory, game } = await open(t);
  for (const descriptor of [
    game.session.services[0],
    (await game.listServices())[0],
    await inventory.describe(),
  ]) {
    assert.deepEqual(
      descriptor.operation_info.assigned.signature,
      descriptor.operation_info.signed.signature,
    );
    assert.deepEqual(
      descriptor.operation_info.named.signature,
      descriptor.operation_info.signed.signature,
    );
    const methods = serviceMethods(descriptor);
    assert.deepEqual(methods.assigned, methods.signed);
    assert.deepEqual(methods.named, methods.signed);
    assert.deepEqual(methods.labels, methods.items);
  }
  assert.deepEqual((await inventory.assigned(false)).args, { flag: false });
  assert.deepEqual((await inventory.named(true)).args, { flag: true });
  assert.deepEqual((await inventory.named()).args, {});
  assert.deepEqual(await inventory.labels(['a', 'b']), ['a', 'b']);
  assert.deepEqual(await inventory.packet(new Map([[1, 'item']])), new Map([[1, 'item']]));
});
