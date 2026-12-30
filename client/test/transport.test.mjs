import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { connect } from '../../addons/stagehand/client.mjs';
import { bundlerEnv, launchFixture } from './fixture.mjs';

test('a missing global WebSocket explains how to supply the constructor', async () => {
  const socket = globalThis.WebSocket;
  try {
    globalThis.WebSocket = undefined;
    await assert.rejects(connect('http://localhost:1234'), /connect\(url, \{ WebSocket \}\)/);
  } finally {
    globalThis.WebSocket = socket;
  }
});

test('the client derives the RPC address from the HTTP or HTTPS base', async () => {
  const seen = [];
  const intercepted = new Error('intercepted WebSocket construction');
  class Socket {
    constructor(url) {
      seen.push(url);
      throw intercepted;
    }
  }

  for (const address of ['http://[::1]:1234/', new URL('https://game.example/#token=hidden')]) {
    await assert.rejects(connect(address, { WebSocket: Socket }), error => error === intercepted);
  }
  for (const suffix of [
    '?token=secret', '/rpc#token=secret', '#other=secret', '#token=',
    '#token=a&token=b', '#token=%ZZ', '#token=a#token=b',
  ]) {
    await assert.rejects(connect('https://game.example' + suffix, { WebSocket: Socket }), TypeError);
  }

  await assert.rejects(
    connect('http://:bad/#token=secret'),
    error => error instanceof TypeError && !JSON.stringify(error).includes('secret'),
  );
  assert.deepEqual(seen, ['ws://[::1]:1234/rpc', 'wss://game.example/rpc']);
  await assert.rejects(connect('ftp://game.example'), /http:\/\/ or https:\/\//);
});

test('a running game serves its client and separate API references', async (t) => {
  const fixture = await launchFixture({ fixture: 'transport', token: 'a+b /?&#=%🦊' });
  t.after(fixture.stop);
  const base = fixture.url;
  const local = await mkdtemp(join(tmpdir(), 'stagehand-download-'));
  t.after(() => rm(local, { recursive: true, force: true }));

  const discovery = await fetch(base);
  assert.equal(discovery.status, 200);
  assert.match(discovery.headers.get('content-type'), /^text\/markdown/);
  const index = await discovery.text();
  assert.match(index, /^# Stagehand\n/);
  assert.match(index, /inspect and control Greeter Demo/);
  assert.match(index, /access token/);
  assert.deepEqual(
    [...index.matchAll(/\]\(\.\/([^)]*)\)/g)].map((link) => link[1]),
    ['client.mjs', 'client.d.mts', 'api.md', 'game.md'],
  );

  const declaration = await fetch(base + '/client.d.mts');
  assert.equal(declaration.status, 200);
  assert.equal(await declaration.text(),
    await readFile(new URL('../../addons/stagehand/client.d.mts', import.meta.url), 'utf8'));

  const reference = await fetch(base + '/api.md');
  assert.equal(reference.status, 200);
  assert.match(reference.headers.get('content-type'), /^text\/markdown/);
  const protocol = new URL('../../addons/stagehand/api.md', import.meta.url);
  assert.equal(await reference.text(), await readFile(protocol, 'utf8'));

  const gameReference = await fetch(base + '/game.md');
  assert.equal(gameReference.status, 200);
  assert.match(gameReference.headers.get('content-type'), /^text\/markdown/);
  const gameDocs = new URL('../../tests/transport/served/game.md', import.meta.url);
  assert.equal(await gameReference.text(), await readFile(gameDocs, 'utf8'));

  const clientAsset = await fetch(base + '/client.mjs');
  assert.equal(clientAsset.status, 200);
  assert.match(clientAsset.headers.get('content-type'), /^text\/javascript/);
  const path = join(local, 'client.mjs');
  await writeFile(path, Buffer.from(await clientAsset.arrayBuffer()));

  const { connectStagehand: connectDownloaded } = await import(pathToFileURL(path));
  const copied = new URL(base + '/#token=a%2Bb%20%2F%3F%26%23%3D%25%F0%9F%A6%8A');
  assert.equal((await fetch(copied)).status, 200);
  const client = await connectDownloaded(copied);
  assert.ok(copied.hash.startsWith('#token='));
  t.after(() => client.close());
  const game = client.service('Fixture');
  const message = 'from the matching client';
  assert.equal(await game.invoke('echo', { value: message }), message);

  await assert.rejects(connectDownloaded(base), { code: -32001 });
  assert.equal((await fetch(base + '/missing')).status, 404);
  assert.equal((await fetch(base + '/rpc', { method: 'POST' })).status, 405);
  const head = await fetch(base + '/client.mjs', { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), clientAsset.headers.get('content-length'));
  assert.equal(await head.text(), '');
  const large = await fetch(base + '/api.md', { headers: { 'X-Test': 'a'.repeat(8192) } });
  assert.equal(large.status, 431);
});

test('a published game bundle preserves core exports and adds named game calls', {
  skip: !process.env.STAGEHAND_ESBUILD && 'Set STAGEHAND_ESBUILD to qualify a game bundle',
}, async (t) => {
  const fixture = await launchFixture({ fixture: 'transport', bundleClient: true });
  t.after(fixture.stop);
  const reference = await fetch(fixture.url + '/api.md');
  assert.equal(await reference.text(), '# Packaged Stagehand API\n');

  const directory = await mkdtemp(join(tmpdir(), 'stagehand-bundle-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const response = await fetch(fixture.url + '/client.mjs');
  assert.equal(response.status, 200);
  const path = join(directory, 'client.mjs');
  await writeFile(path, Buffer.from(await response.arrayBuffer()));

  const bundled = await import(pathToFileURL(path));
  const core = await import('../../addons/stagehand/client.mjs');
  assert.deepEqual(Object.keys(bundled).sort(), Object.keys(core).sort());
  const declarations = await (await fetch(fixture.url + '/client.d.mts')).text();
  const index = await (await fetch(fixture.url)).text();
  assert.match(index, /\[Client types\]\(\.\/client\.d\.mts\)/);
  assert.match(index, /\[Stagehand types\]\(\.\/stagehand\.d\.mts\)/);
  const types = await (await fetch(fixture.url + '/stagehand.d.mts')).text();
  assert.equal(types, await readFile('addons/stagehand/client.d.mts', 'utf8'));
  const tools = await bundled.connectStagehand(fixture.connectionUrl);
  t.after(() => tools.close());
  assert.ok((await tools.listServices()).some(service => service.label === 'Fixture'));
  assert.match(declarations, /interface Greeter extends RemoteService/);
  assert.doesNotMatch(declarations, /from ['"]godot-stagehand['"]/);

  const client = await bundled.connect(fixture.connectionUrl);
  t.after(() => client.close());
  assert.equal(await client.services.fixture.echo({ value: 'bundled' }), 'bundled');
});

test('loopback rejects foreign Host and browser Origin independently of token setup', async (t) => {
  const fixture = await launchFixture({ fixture: 'transport', token: '' });
  t.after(fixture.stop);
  const base = fixture.url;

  for (const origin of ['https://example.invalid', 'null', '']) {
    const refused = await upgrade(base, { Origin: origin });
    assert.equal(refused.status, 403);
  }

  const badHost = 'example.invalid:' + new URL(base).port;
  assert.equal(await httpStatus(base + '/api.md', { Host: badHost }), 403);
  assert.equal((await upgrade(base, { Host: badHost })).status, 403);
  assert.equal((await upgrade(base, { 'Sec-WebSocket-Version': '12' })).status, 426);
  assert.equal((await upgrade(base, { 'Sec-WebSocket-Key': 'not-a-nonce' })).status, 400);

  const forwardedPort = new URL(base).port === '49153' ? 49154 : 49153;
  const forwardedHost = { Host: `127.0.0.1:${forwardedPort}` };
  assert.equal(await httpStatus(base + '/api.md', forwardedHost), 200);
  const forwarded = await upgrade(base, forwardedHost);
  assert.equal(forwarded.status, 101);
  forwarded.socket.destroy();

  const client = await connect(fixture.url);
  t.after(() => client.close());
  assert.equal(await client.service('Fixture').invoke('echo', { value: true }), true);
});

test('standard extended lengths and fragmented replies work with the default client', async (t) => {
  const fixture = await launchFixture({ fixture: 'transport' });
  t.after(fixture.stop);
  const client = await connect(fixture.connectionUrl);
  t.after(() => client.close());
  const game = client.service('Fixture');

  for (const size of [256, 256 * 1024, 2 * 1024 * 1024]) {
    const value = 'x'.repeat(size);
    assert.ok(await game.invoke('echo', { value }) === value, `${size} bytes round-trip`);
  }
});

test('fragmented UTF-8 text survives split TCP writes and an interleaved ping', async (t) => {
  const fixture = await launchFixture({ fixture: 'transport', token: '' });
  t.after(fixture.stop);
  const { status, socket } = await upgrade(fixture.url);
  assert.equal(status, 101);
  t.after(() => socket.destroy());

  const request = Buffer.from(JSON.stringify({
    jsonrpc: '2.0', id: '🌱', method: 'session.hello', params: {protocol: 2},
  }));
  const split = request.indexOf(Buffer.from('🌱')) + 1;
  const first = frame(1, request.subarray(0, split), { final: false });
  socket.write(first.subarray(0, 4));
  await delay(35);
  socket.write(Buffer.concat([
    first.subarray(4), frame(9, Buffer.from('x')), frame(0, request.subarray(split)),
  ]));

  const [pong, reply] = await readFrames(socket, 2);
  assert.equal(pong.opcode, 10);
  assert.equal(pong.body.toString(), 'x');
  assert.equal(reply.opcode, 1);
  assert.equal(JSON.parse(reply.body).id, '🌱');

  socket.write(frame(8, Buffer.from([3, 232])));
  const [close] = await readFrames(socket, 1);
  assert.equal(close.opcode, 8);
  assert.equal(close.body.readUInt16BE(), 1000);
});

test('an authenticated message can take over five seconds while bytes keep arriving', async (t) => {
  const fixture = await launchFixture({ fixture: 'transport', token: '' });
  t.after(fixture.stop);
  const { status, socket } = await upgrade(fixture.url);
  assert.equal(status, 101);
  t.after(() => socket.destroy());

  socket.write(frame(1, Buffer.from('{"jsonrpc":"2.0","id":1,"method":"session.hello","params":{"protocol":2}}')));
  const [hello] = await readFrames(socket, 1);
  assert.equal(JSON.parse(hello.body).result.protocol, 2);

  const requestPrefix = Buffer.from('{"jsonrpc":"2.0","id":2,');
  socket.write(frame(1, requestPrefix, { final: false }));
  for (let index = 0; index < 5; index += 1) {
    await delay(1100);
    socket.write(frame(0, Buffer.from(' '), { final: false }));
  }

  socket.write(frame(0, Buffer.from('"method":"services.list"}')));
  const [reply] = await readFrames(socket, 1);
  assert.equal(JSON.parse(reply.body).id, 2);
});

test('invalid frames use standard close codes before reaching the RPC dispatcher', async (t) => {
  const fixture = await launchFixture({ fixture: 'transport', token: '' });
  t.after(fixture.stop);
  const base = fixture.url;

  const cases = [
    { label: 'unmasked client frame', bytes: Buffer.from([0x81, 0]), code: 1002 },
    { label: 'unexpected continuation', bytes: frame(0), code: 1002 },
    {
      label: 'fragmented control frame',
      bytes: frame(9, Buffer.alloc(0), { final: false }),
      code: 1002,
    },
    { label: 'binary message', bytes: frame(2), code: 1003 },
    { label: 'invalid UTF-8', bytes: frame(1, Buffer.from([0xe0, 0x80, 0x80])), code: 1007 },
    { label: 'invalid close payload', bytes: frame(8, Buffer.from([3])), code: 1002 },
  ];

  const oversized = Buffer.alloc(14);
  oversized[0] = 0x81;
  oversized[1] = 0xff;
  oversized.writeBigUInt64BE(8n * 1024n * 1024n + 1n, 2);
  cases.push({ label: 'oversized message', bytes: oversized, code: 1009 });

  const continuation = Buffer.from(oversized);
  continuation[0] = 0x80;
  continuation.writeBigUInt64BE(8n * 1024n * 1024n, 2);
  const fragments = Buffer.concat([frame(1, Buffer.from('x'), { final: false }), continuation]);
  cases.push({ label: 'fragmented message exceeds the limit', bytes: fragments, code: 1009 });

  for (const { label, bytes, code } of cases) {
    const { socket } = await upgrade(base);
    try {
      socket.write(bytes);
      const [close] = await readFrames(socket, 1);
      assert.equal(close.opcode, 8, label);
      assert.equal(close.body.readUInt16BE(), code, label);
    } finally {
      socket.destroy();
    }
  }
});

function frame(opcode, payload = Buffer.alloc(0), { final = true } = {}) {
  assert.ok(payload.length < 126);
  const mask = [1, 2, 3, 4];
  const bytes = Buffer.from([(final ? 0x80 : 0) | opcode, 0x80 | payload.length, ...mask]);
  const body = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
  return Buffer.concat([bytes, body]);
}

async function readFrames(socket, count) {
  const frames = [];
  let bytes = Buffer.alloc(0);
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    bytes = Buffer.concat([bytes, chunk]);
    while (bytes.length >= 2) {
      const opcode = bytes[0] & 0xf;
      let length = bytes[1];
      let offset = 2;
      assert.ok(length < 127, 'test reader expects small control or session frames');
      if (length === 126) {
        if (bytes.length < 4) break;

        length = bytes.readUInt16BE(2);
        offset = 4;
      }
      if (bytes.length < offset + length) break;

      frames.push({ opcode, body: bytes.subarray(offset, offset + length) });
      bytes = bytes.subarray(offset + length);
      if (frames.length === count) return frames;
    }
  }

  throw new Error('WebSocket closed before the expected frames arrived');
}

function httpStatus(url, headers) {
  return new Promise((resolve, reject) => {
    const req = get(url, { headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on('error', reject);
  });
}

function upgrade(base, extra = {}) {
  return new Promise((resolve, reject) => {
    const req = get(base + '/rpc', {
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...extra,
      },
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode });
    });
    req.on('upgrade', (res, socket, head) => {
      socket.setTimeout(3500, () => socket.destroy(new Error('fixture frame timeout')));
      if (head.length) socket.unshift(head);

      resolve({ status: res.statusCode, socket });
    });
    req.on('error', reject);
  });
}

test('staged addons produce identical downloads without exposing build paths', {
  skip: !process.env.STAGEHAND_ESBUILD && 'Set STAGEHAND_ESBUILD to qualify a game bundle',
}, async (t) => {
  const tool = new URL('../../tools/bundle.mjs', import.meta.url);
  const root = await mkdtemp(join(tmpdir(), 'stagehand-bundle-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeFile(join(root, 'game.mjs'), "export * from 'godot-stagehand';\nexport const title = 'Demo';");
  await writeFile(join(root, 'build.mjs'), `
    import { buildClient } from ${JSON.stringify(tool.href)};
    await buildClient({ entry: 'game.mjs', output: 'client.mjs', addon: process.argv[2] });
  `);

  const downloads = [];
  for (const name of ['first', 'second']) {
    await cp('addons/stagehand/client.mjs', join(root, name, 'client.mjs'));
    execFileSync(process.execPath, ['build.mjs', name], {
      cwd: root,
      env: bundlerEnv(),
    });
    downloads.push(await readFile(join(root, 'client.mjs'), 'utf8'));
  }
  assert.ok(downloads[0] === downloads[1], 'The addon staging directory changed the client');
  assert.match(downloads[0], /^\/\/ godot-stagehand\/client\.mjs$/m);
  assert.match(downloads[0], /^\/\/ game\.mjs$/m);
});

test('bundling without esbuild gives the install command and needs no project setup', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stagehand-no-esbuild-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await symlink(join(process.cwd(), 'tools'), join(dir, 'tools'), 'junction');
  const build = join(dir, 'tools/bundle.mjs');
  await writeFile(join(dir, 'game.mjs'), "export * from 'godot-stagehand'");
  assert.throws(
    () => execFileSync(process.execPath, [build, 'game.mjs', 'out.mjs'], {
      cwd: dir,
      env: { ...process.env, PATH: '', NODE_PATH: '' },
      stdio: 'pipe',
    }),
    /npm install --save-dev esbuild/,
  );
});
