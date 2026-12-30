import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { StagehandClient, RemoteService } from '../../addons/stagehand/client.mjs';

// Drive the production router. A single message can deliver several RPCs before
// the continuation of any one promise runs.
class Socket extends EventTarget {
  OPEN = 1;
  readyState = 1;
  sent = [];
  send(bytes) {
    this.sent.push(JSON.parse(bytes));
  }
  deliver(...items) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(items) }));
  }
}

function fixture() {
  const wire = new Socket();
  const client = new StagehandClient(wire);
  const service = new RemoteService(client, 'match');
  const reply = (index, result) => ({ id: wire.sent[index].id, result });
  const event = (action) => ({
    method: 'events.published',
    params: {
      id: 'match',
      event: 'completed',
      subscription: wire.sent[0].params.subscription,
      value: { action },
    },
  });
  const ack = () => wire.deliver(reply(0, true));
  const receipt = () => reply(1, { action: 'mine', status: 'accepted' });
  const retired = { method: 'references.retired', params: { id: 'match' } };
  return { wire, client, service, reply, event, ack, receipt, retired };
}

test('the client rejects an older hello before binding services', async () => {
  const { client, wire, reply } = fixture();
  const hello = client.request('session.hello', { protocol: 2 });
  wire.deliver(reply(0, { protocol: 1, objects: [] }));
  await assert.rejects(hello, /Unsupported Stagehand protocol/);
});

test('a lost subscription reply can be undone using the original client ID', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { wire, service, reply } = fixture();
  const pending = service.subscribe('changed', () => {});
  t.mock.timers.tick(10001);
  await assert.rejects(pending, /timed out/);
  const [start, stop] = wire.sent;
  assert.equal(typeof start.params.subscription, 'string');
  assert.equal(stop.method, 'events.unsubscribe');
  assert.equal(stop.params.subscription, start.params.subscription);
  wire.deliver(reply(0, true), reply(1, true));
});

test('abort while waiting for readiness immediately unsubscribes and never submits', async () => {
  const { wire, service, ack, reply } = fixture();
  const abort = new AbortController();
  const pending = service.perform('play', {}, { signal: abort.signal });
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(
    wire.sent.map((r) => r.method),
    ['events.subscribe', 'events.unsubscribe'],
  );
  ack();
  wire.deliver(reply(1, true));
  await turn();
  assert.equal(wire.sent.length, 2);
});

for (const order of ['event first', 'receipt first']) {
  test('matching completion survives immediate retirement, ' + order, async () => {
    const { wire, service, ack, event, receipt, retired } = fixture();
    const accepting = service.start('play');
    ack();
    await turn();
    const pair = [event('mine'), receipt()];
    wire.deliver(
      event('someone else'),
      ...(order === 'event first' ? pair : pair.reverse()),
      retired,
    );
    const ticket = await accepting;
    assert.equal(ticket.id, 'mine');
    assert.deepEqual(await ticket.finished, { action: 'mine' });
    assert.equal(ticket.cancel, undefined);
  });
}

for (const acknowledged of [false, true]) {
  test(
    'abort after submission preserves ' + (acknowledged ? 'accepted identity' : 'uncertainty'),
    async () => {
      const { wire, service, ack, receipt, reply } = fixture();
      const abort = new AbortController();
      const pending = service.perform('play', {}, { signal: abort.signal });
      ack();
      await turn();
      if (acknowledged) wire.deliver(receipt());
      await turn();
      abort.abort();
      await assert.rejects(pending, (error) => {
        assert.equal(error.name, 'AbortError');
        assert.equal(error.submitted, true);
        assert.equal(error.action, acknowledged ? 'mine' : undefined);
        return true;
      });
      if (!acknowledged) wire.deliver(receipt());
      wire.deliver(reply(2, true));
      assert.equal(wire.sent.filter((r) => r.method === 'service.invoke').length, 1);
    },
  );
}

test('stream loss rejects only the affected action and tears down its listener', async () => {
  const { wire, service, ack, receipt, reply, client } = fixture();
  const pending = service.start('play');
  ack();
  await turn();
  wire.deliver(receipt());
  const ticket = await pending;
  const error = { id: 'match', subscription: 'other', code: -32010, message: 'other failure' };
  wire.deliver({ method: 'stream.error', params: error });
  await turn();
  wire.deliver({
    method: 'stream.error',
    params: {
      ...error,
      subscription: wire.sent[0].params.subscription,
      message: 'lost completion',
    },
  });
  await assert.rejects(ticket.finished, { message: /lost completion/, action: 'mine' });
  assert.equal(client.listenerCount('notification'), 0);
  wire.deliver(reply(2, true));
});

test('accepted work has a finite client deadline even when the host falls silent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { wire, service, ack, receipt, reply } = fixture();
  const pending = service.start('play', {}, { timeoutMs: 40 });
  ack();
  await turn();
  wire.deliver(receipt());
  const action = await pending;
  t.mock.timers.tick(41);
  await assert.rejects(action.finished, { name: 'TimeoutError', action: 'mine' });
  wire.deliver(reply(2, true));
});

test('local serialization failure never claims a move was submitted', async () => {
  const { wire, service, ack, reply } = fixture();
  const args = {};
  args.cycle = args;
  const play = service.perform('play', args);
  ack();
  await assert.rejects(play, (error) => /cyclic/.test(error.message) && !error.submitted);
  assert.deepEqual(
    wire.sent.map((item) => item.method),
    ['events.subscribe', 'events.unsubscribe'],
  );
  wire.deliver(reply(1, true));
});

test('lost completion before the receipt is different from an RPC refusal', async () => {
  const { wire, service, ack, reply } = fixture();
  const play = service.perform('play');
  ack();
  await turn();
  wire.deliver({
    method: 'stream.error',
    params: {
      subscription: wire.sent[0].params.subscription,
      code: -32010,
      message: 'lost event',
    },
  });
  await assert.rejects(play, { submitted: true, message: /lost event/ });
  wire.deliver(reply(2, true));
});

test('a client deadline clears all local work after a missing receipt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { wire, service, ack, reply, client } = fixture();
  const play = service.perform('play', {}, { timeoutMs: 40 });
  ack();
  await turn();
  t.mock.timers.tick(41);
  await assert.rejects(play, { name: 'TimeoutError', submitted: true });
  assert.equal(wire.sent[2].method, 'events.unsubscribe');
  wire.deliver(reply(2, true));
  assert.equal(client.listenerCount('close'), 0);
});

test('observations coalesce updates while an async predicate is pending', async () => {
  const { wire, service, ack, reply, event } = fixture();
  const gate = Promise.withResolvers();
  const seen = [];
  const waiting = service.waitFor(
    async (value) => {
      seen.push(value);
      if (value === 1) await gate.promise;
      return value === 2;
    },
    { event: 'completed' },
  );
  ack();
  await turn();
  wire.deliver(reply(1, { value: 1 }));
  await turn();
  wire.deliver(event('x'), event('y'));
  await turn();
  assert.equal(wire.sent.length, 2);
  gate.resolve();
  await turn();
  wire.deliver(reply(2, { value: 2 }));
  assert.equal(await waiting, 2);
  assert.deepEqual(seen, [1, 2]);
  assert.equal(wire.sent[3].method, 'events.unsubscribe');
  wire.deliver(reply(3, true));
});

test('aborting a live subscription removes its route exactly once', async () => {
  const { wire, service, ack, event, reply } = fixture();
  const controller = new AbortController();
  const seen = [];
  const pending = service.subscribe('completed', (item) => seen.push(item.value.action), {
    signal: controller.signal,
  });
  wire.deliver(event('early'));
  ack();
  const stop = await pending;
  controller.abort();
  wire.deliver(event('late'));
  assert.deepEqual(seen, ['early']);
  assert.equal(wire.sent[1].method, 'events.unsubscribe');
  wire.deliver(reply(1, true));
  await stop();
  assert.equal(wire.sent.length, 2);
});

test('host refusal keeps its RPC code and does not promise an action', async () => {
  const { wire, service, ack, reply } = fixture();
  const play = service.perform('play');
  ack();
  await turn();
  wire.deliver({ id: wire.sent[1].id, error: { code: -32030, message: 'busy' } });
  await assert.rejects(play, (error) => error.code === -32030 && !error.submitted);
  wire.deliver(reply(2, true));
});
