import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';

const protocolVersion = 2;
const spectatorVersion = '2';
const wrappedObjects = new WeakMap();
const pendingCaptures = new WeakMap();
const defaultWaitMs = 30_000;

export class GodotValue {
  constructor(native) {
    this.native = native;
  }

  get type() {
    return this.native.type;
  }

  get args() {
    return this.native.args;
  }

  toJSON() {
    return { $godot: this.native };
  }
}

function decode(value, client) {
  if (Array.isArray(value)) {
    return value.map((item) => decode(item, client));
  }

  if (value && typeof value === 'object') {
    if (Object.hasOwn(value, '$ref')) {
      return client.reference(value.$ref, value.$service);
    }

    if (Object.hasOwn(value, '$dictionary')) {
      return new Map(
        value.$dictionary.map(([key, item]) => [decode(key, client), decode(item, client)]),
      );
    }

    if (Object.hasOwn(value, '$godot')) {
      const native = value.$godot;
      if (typeof native === 'string') {
        if (native.startsWith('i:')) {
          return BigInt(native.slice(2));
        }

        if (native.startsWith('f:')) {
          return { inf: Infinity, '-inf': -Infinity, nan: NaN }[native.slice(2)];
        }

        if (native.startsWith('sn:')) {
          return native.slice(3);
        }
      }

      return new GodotValue(native);
    }

    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, decode(item, client)]),
    );
  }

  return value;
}

function encode(value, client, depth = 0) {
  if (depth > 16) {
    throw new TypeError('Value is cyclic or exceeds the maximum nesting depth');
  }

  value = wrappedObjects.get(value) ?? value;

  const next = (item) => encode(item, client, depth + 1);
  if (typeof value === 'bigint') {
    return { $godot: `i:${value}` };
  }

  if (typeof value === 'number' && !Number.isFinite(value)) {
    return { $godot: `f:${Number.isNaN(value) ? 'nan' : value < 0 ? '-inf' : 'inf'}` };
  }

  if (value instanceof RemoteReference) {
    if (value.client !== client) throw new TypeError('Reference belongs to another connection');
    return { $ref: value.id };
  }

  if (value instanceof GodotValue) {
    return value.toJSON();
  }

  if (value instanceof Map) {
    return { $dictionary: [...value].map(([key, item]) => [next(key), next(item)]) };
  }

  if (Array.isArray(value)) {
    return value.map(next);
  }

  if (value && typeof value === 'object') {
    if (Object.keys(value).some((key) => ['$ref', '$godot', '$dictionary'].includes(key))) {
      return { $dictionary: Object.entries(value).map(([key, item]) => [key, next(item)]) };
    }

    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, next(item)]));
  }

  return value;
}

class RemoteReference {
  constructor(client, id) {
    this.client = client;
    this.id = id;
  }

  subscribe(event, listener, options) {
    return this.client.subscribe(this.id, event, listener, options);
  }
}

// Install the event route before doing the first read or submitting an action.
// Cleanup must not wait for an unresponsive host to acknowledge unsubscribe.
function watch(remote, event, { signal, timeoutMs = defaultWaitMs }, receive, begin) {
  signal?.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers();
  const lifetime = new AbortController();
  let timer, unsubscribe;
  const scope = {
    signal: lifetime.signal,
    stopped: false,
    finish(value) {
      scope.stopped = true;
      resolve(value);
    },
    fail(error) {
      scope.stopped = true;
      reject(error);
    },
    deadline(ms) {
      if (!Number.isFinite(ms) || ms < 0 || ms > 2147483647)
        throw new RangeError('Expected a finite nonnegative 32-bit timeoutMs');
      clearTimeout(timer);
      timer = setTimeout(
        () => scope.fail(new DOMException('Stagehand wait timed out', 'TimeoutError')),
        ms,
      );
    },
  };
  const abort = () => scope.fail(signal.reason);
  // Let a receipt already delivered in this batch match its completion first.
  const lost = (error) => queueMicrotask(() => scope.fail(error));
  const close = () => lost(new Error('Stagehand disconnected (connection closed)'));
  const retired = (item) => {
    if (item.method === 'references.retired' && item.params.id === remote.id)
      lost(new Error('Stagehand endpoint was removed'));
  };
  if (timeoutMs !== null) scope.deadline(timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  remote.client.once('close', close);
  remote.client.on('notification', retired);
  async function listen() {
    const stop = await remote.subscribe(
      event,
      (item) => {
        if (!scope.stopped) receive(item, scope);
      },
      { signal: lifetime.signal, onError: lost },
    );
    if (scope.stopped) return stop();
    unsubscribe = stop;
    return begin(scope);
  }
  listen().catch(scope.fail);
  return promise.finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    remote.client.off('close', close);
    remote.client.off('notification', retired);
    lifetime.abort();
    unsubscribe?.().catch(() => {});
  });
}

export class RemoteService extends RemoteReference {
  get active() {
    return this.client.hasService(this.id);
  }

  describe() {
    return this.client.request('service.describe', { id: this.id });
  }

  observe(options) {
    return this.client.request('service.observe', { id: this.id }, options);
  }

  invoke(operation, params = {}, options) {
    return this.client.request('service.invoke', { id: this.id, operation, params }, options);
  }

  async waitFor(predicate, { event = 'changed', read, ...options } = {}) {
    let ready = false,
      pending = false,
      dirty = false;
    // A change during a read requires another snapshot. Never overlap reads.
    const refresh = async (scope) => {
      dirty = true;
      if (!ready || pending) return;
      pending = true;
      try {
        while (dirty && !scope.stopped) {
          dirty = false;
          const value = read ? await read() : (await this.observe({ signal: scope.signal })).value;
          if (!scope.stopped && (await predicate(value))) scope.finish(value);
        }
      } catch (error) {
        scope.fail(error);
      } finally {
        pending = false;
      }
    };
    return watch(
      this,
      event,
      options,
      (_, scope) => refresh(scope),
      (scope) => {
        ready = true;
        return refresh(scope);
      },
    );
  }

  async start(operation, params = {}, options = {}) {
    const accepted = Promise.withResolvers();
    const early = [];
    let submitted = false,
      id;
    const finished = watch(
      this,
      'completed',
      { signal: options.signal, timeoutMs: options.timeoutMs ?? defaultWaitMs },
      ({ value }, scope) => {
        if (!submitted) return;
        if (!id) early.push(value);
        else if (value?.action === id) scope.finish(value);
      },
      async (scope) => {
        submitted = true;
        const receipt = await this.invoke(operation, params, { signal: scope.signal });
        if (scope.stopped) return;
        if (receipt?.status !== 'accepted' || typeof receipt.action !== 'string' || !receipt.action)
          throw new Error('Expected an accepted action receipt');
        id = receipt.action;
        accepted.resolve(id);
        const result = early.find((value) => value?.action === id);
        early.length = 0;
        if (result) scope.finish(result);
        else if (options.timeoutMs === undefined && receipt.completionTimeoutMs !== undefined)
          scope.deadline(receipt.completionTimeoutMs);
      },
    ).catch((error) => {
      if (!submitted || error?.submitted === false) throw error;
      if (error instanceof RpcError && !error.subscription && !error.submitted) throw error;
      const failure = new Error(
        (error?.message ?? error) + '. Action outcome is unknown, do not replay automatically',
        { cause: error },
      );
      Object.assign(failure, error, { name: error?.name ?? 'Error', submitted: true, action: id });
      throw failure;
    });
    // Before acceptance, reject start itself. Later failures belong to the ticket.
    finished.catch(accepted.reject);
    return { id: await accepted.promise, status: 'accepted', finished };
  }

  async perform(operation, params = {}, options = {}) {
    return (await this.start(operation, params, options)).finished;
  }

  condition(name) {
    return { service: this, name };
  }
}

// One continuation per live view. The game decides which observations matter.
export function createSpectator(waitFor, project) {
  let lastKey;
  let started = false;
  let waiting = false;

  async function next(options) {
    if (waiting) throw new Error('This observer is already waiting for a view');

    waiting = true;
    try {
      let candidate;
      await waitFor((state) => {
        candidate = project(state);
        return candidate !== null && (!started || !isDeepStrictEqual(candidate.key, lastKey));
      }, options);
      const { key, ...frame } = candidate;
      // Keep a caller's edits to the delivered view out of the next comparison.
      lastKey = structuredClone(key);
      started = true;
      return frame;
    } finally {
      waiting = false;
    }
  }

  return {
    async spectateOnce({ signal, timeoutMs } = {}) {
      try {
        return await next({ signal, timeoutMs: timeoutMs ?? defaultWaitMs });
      } catch (error) {
        if (error.name === 'TimeoutError' && !signal?.aborted) return null;
        throw error;
      }
    },

    async *spectate({ signal } = {}) {
      // No idle deadline or polling. Each pull subscribes before reading the latest view.
      while (true) yield await next({ signal, timeoutMs: null });
    },
  };
}

export class Spectator extends RemoteService {
  constructor(client, id) {
    super(client, id);
    const project = (view) => view === null ? null : { key: encode(view, this.client), view };
    Object.assign(this, createSpectator(this.waitFor.bind(this), project));
  }
}

export class RemoteObject extends RemoteReference {}

// Only native handles obtained from a connected host gain reflection and GUI helpers.
function nativeObject(target) {
  const { client } = target;
  const access = client.object?.operations ?? [];
  if (access.includes('inspect')) target.inspect = () => client.object.inspect({ target });
  if (access.includes('get')) target.get = (property) => client.object.get({ target, property });
  if (access.includes('set'))
    target.set = (property, value) => client.object.set({ target, property, value });
  if (access.includes('call'))
    target.call = (method, ...args) => client.object.call({ target, method, args });
  if (client.input?.operations.includes('click'))
    target.click = () => client.input.click({ target });
  return target;
}

function budgets({ maxSimulationSeconds, maxWallMs, ...params }) {
  if (maxSimulationSeconds !== undefined) params.max_simulation_seconds = maxSimulationSeconds;
  if (maxWallMs !== undefined) params.max_wall_ms = maxWallMs;
  return params;
}

async function controlledAction(remote, method, params) {
  const ticket = await remote.start(method, params);
  const action = ticket.id;
  return {
    ...ticket,
    cancel: () => remote.invoke('cancel', { action }),
    getStatus: () => remote.invoke('status', { action }),
  };
}

export class Input extends RemoteService {
  tap(input) {
    return this.sequence({ ticks: 1, events: [{ at_tick: 0, pressed: true, input }] });
  }

  async startSequence(params) {
    return controlledAction(this, 'sequence', params);
  }

  async startMouseMove(params) {
    return controlledAction(this, 'move_mouse_to', params);
  }

  async startHoldUntil(params) {
    return controlledAction(this, 'hold_until', budgets(params));
  }

  async sequence(params) {
    return (await this.startSequence(params)).finished;
  }

  async moveMouseTo(params) {
    return (await this.startMouseMove(params)).finished;
  }

  async holdUntil(params) {
    return (await this.startHoldUntil(params)).finished;
  }

  moveMouse(params) {
    return this.invoke('move_mouse', params);
  }
}

export class Screen extends RemoteService {
  capture(params = {}) {
    // The server retains one large capture per connection while we read its chunks.
    const previous = pendingCaptures.get(this.client) ?? Promise.resolve();
    const capture = previous.then(() => this.#capture(params));
    pendingCaptures.set(
      this.client,
      capture.then(
        () => {},
        () => {},
      ),
    );

    return capture;
  }

  async #capture(params) {
    const { base64, byte_length: length, ...info } = await this.invoke('capture', params);
    if (base64 !== undefined) {
      return { ...info, image: Buffer.from(base64, 'base64') };
    }

    if (!Number.isSafeInteger(length) || length <= 0) {
      throw new Error('Invalid screenshot length');
    }

    const chunks = [];
    let offset = 0;
    while (offset < length) {
      const page = await this.invoke('capture_chunk', { capture: info.capture, offset });
      const chunk = Buffer.from(page.base64, 'base64');
      if (
        chunk.length === 0 ||
        page.next_offset !== offset + chunk.length ||
        page.next_offset > length
      ) {
        throw new Error('Invalid screenshot chunk');
      }

      chunks.push(chunk);
      offset = page.next_offset;
    }

    return { ...info, image: Buffer.concat(chunks, length) };
  }
}

class Scene extends RemoteService {
  async find(query) {
    const { nodes } = await this.query({ ...query, offset: 0, limit: 1 });
    return nodes[0]?.node ?? null;
  }

  async one(query) {
    const { nodes, more } = await this.query({ ...query, offset: 0, limit: 2 });
    if (!nodes.length) throw new Error('No matching node');
    if (nodes.length > 1) {
      const paths = nodes.map((row) => row.path).join(', ');
      throw new Error('Multiple matching nodes: ' + paths + (more ? ', …' : ''));
    }

    return nodes[0].node;
  }

  async all(query) {
    const result = [];
    for (;;) {
      const { nodes, more } = await this.query({ ...query, offset: result.length, limit: 1000 });
      for (const { node } of nodes) result.push(node);
      if (!more) return result;
    }
  }
}

// Only host tools get these conveniences. A game contract may have the same name.
const tools = {
  runtime: [RemoteService, ['info']],
  scene: [Scene, ['current', 'query']],
  object: [RemoteService, ['inspect', 'get', 'set', 'call']],
  script: [RemoteService, ['evaluate']],
  recorder: [RemoteService, ['record', 'stop', 'read', 'discard', 'inspect']],
  conditions: [RemoteService, ['status', 'cancel']],
  input: [Input, ['actions', 'click', 'press', 'release', 'scroll', 'status', 'cancel']],
  screen: [Screen, ['viewports', 'dimensions']],
};

function tool(client, { label, id, operations }) {
  const [Type, shortcuts] = tools[label];
  const service = new Type(client, id);
  service.operations = operations;
  for (const name of shortcuts) {
    if (operations.includes(name)) service[name] = (params) => service.invoke(name, params);
  }
  if (label === 'input' && !operations.includes('hold_until')) {
    service.holdUntil = service.startHoldUntil = undefined;
  }
  return service;
}

export class RpcError extends Error {
  constructor(error) {
    super(error.message);
    this.name = 'RpcError';
    this.code = error.code;
    this.data = error.data;
    if (error.data?.submitted === true) this.submitted = true;
    if (error.subscription) this.subscription = error.subscription;
  }
}

const scalarTypes = new Set(['bool', 'int', 'float', 'string', 'dictionary', 'variant']);

function supported(type) {
  return (
    scalarTypes.has(type) || (type && scalarTypes.has(type.array) && Object.keys(type).length === 1)
  );
}

// StringName keys (including Godot's dot assignment) can turn any signature
// record into a Map. Only these protocol records have string-only keys.
function metadata(value) {
  return value instanceof Map ? Object.fromEntries(value) : value;
}

function normalizeOperationInfo(descriptor) {
  const info = descriptor.operation_info;
  if (!info) return;

  descriptor.operation_info = metadata(info);
  for (const name of descriptor.operations) {
    if (!Object.hasOwn(descriptor.operation_info, name)) continue;

    const details = metadata(descriptor.operation_info[name]);
    descriptor.operation_info[name] = details;
    if (!details?.signature) continue;

    const spec = metadata(details.signature);
    details.signature = spec;
    if (!Array.isArray(spec.parameters)) continue;

    spec.returns = metadata(spec.returns);
    spec.parameters = spec.parameters.map((item) => {
      const parameter = metadata(item);
      if (parameter?.type) parameter.type = metadata(parameter.type);
      return parameter;
    });
  }
}

// Copy the public shape once, independently of the descriptor returned to callers.
function signature(info) {
  if (!info || !Object.hasOwn(info, 'signature')) return null;
  const spec = info.signature;
  if (!Array.isArray(spec?.parameters) || !(spec.returns === 'void' || supported(spec.returns)))
    return undefined;
  const names = new Set();
  const parameters = [];
  let optional = false;
  for (const p of spec.parameters) {
    if (
      !p ||
      typeof p.name !== 'string' ||
      !p.name ||
      names.has(p.name) ||
      !supported(p.type) ||
      ('optional' in p && typeof p.optional !== 'boolean') ||
      (optional && !p.optional)
    )
      return undefined;
    optional = !!p.optional;
    names.add(p.name);
    parameters.push({ name: p.name, type: structuredClone(p.type), optional });
  }
  return { parameters, returns: structuredClone(spec.returns) };
}

export function isSpectator({ contract, version }) {
  return contract === 'Spectator' && version === spectatorVersion;
}

// Shared with the opt-in declaration writer. null denotes a payload operation.
export function serviceMethods(descriptor) {
  const info = descriptor.operation_info ?? {};
  const methods = Object.create(null);
  for (const name of [...descriptor.operations].sort()) {
    if ((name === 'spectate' || name === 'spectateOnce') && isSpectator(descriptor)) continue;
    if (['then', 'toJSON', 'id', 'client'].includes(name) || name in RemoteService.prototype)
      continue;
    methods[name] = signature(Object.hasOwn(info, name) ? info[name] : undefined);
  }
  return methods;
}

function gameService(client, entry) {
  const Service = isSpectator(entry) ? Spectator : RemoteService;
  const remote = new Service(client, entry.id);
  for (const [name, spec] of Object.entries(entry.methods)) {
    Object.defineProperty(remote, name, {
      value: async (...args) => {
        if (entry.conflict || spec === undefined)
          throw new TypeError('Invalid or conflicting signature for ' + name);
        if (spec === null) {
          if (
            args.length > 1 ||
            (args.length && (!args[0] || typeof args[0] !== 'object' || Array.isArray(args[0])))
          )
            throw new TypeError(name + ' expects a parameter object');
          return remote.invoke(name, args[0]);
        }
        const { parameters } = spec;
        if (
          args.length > parameters.length ||
          args.includes(undefined) ||
          parameters.slice(args.length).some((p) => !p.optional)
        )
          throw new TypeError('Invalid arguments for ' + name);
        return remote.invoke(
          name,
          Object.fromEntries(args.map((value, i) => [parameters[i].name, value])),
        );
      },
    });
  }
  return remote;
}

function mismatch(binding, entry) {
  if (entry.conflict) return 'conflicting service descriptors';
  if (entry.version !== binding.version) return 'found ' + entry.contract + ' v' + entry.version;
  for (const op of binding.requires ?? []) {
    if (!entry.operations.includes(op)) return 'missing operation ' + op;
    if (binding.signatures && !isDeepStrictEqual(entry.methods[op], binding.signatures[op]))
      return 'incompatible signature for ' + op;
  }
}

export class StagehandClient extends EventEmitter {
  #socket;
  #pending = new Map();
  #nextId = 0;
  #subscriptions = new Map();
  #bindings = new Map();
  #bound = new Map();
  #descriptors = new Map();
  #instances = new Map();

  constructor(socket, { services = {} } = {}) {
    super();
    this.#socket = socket;
    this.services = Object.create(null);
    for (const [alias, binding] of Object.entries(services)) {
      const contract = binding.contract ?? alias;
      if (binding.bind) {
        if (this.#bindings.has(contract))
          throw new Error('Duplicate service contract: ' + contract);
        this.#bindings.set(contract, binding);
      }
      Object.defineProperty(this.services, alias, {
        enumerable: true,
        get: () => {
          const entry = this.#listed(binding.label ?? contract);
          if (entry?.contract === contract && !mismatch(binding, entry))
            return binding.bind ? this.#bind(entry) : this.serviceById(entry.id);
        },
      });
    }
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      for (const item of Array.isArray(message) ? message : [message]) {
        if (Object.hasOwn(item, 'id')) {
          const request = this.#pending.get(item.id);
          if (!request) {
            continue;
          }

          if (item.error) {
            request.reject(new RpcError(item.error));
          } else {
            try {
              const result = decode(item.result, this);
              if (request.method === 'session.hello') {
                if (result.protocol !== protocolVersion) throw new Error('Unsupported Stagehand protocol');

                this.#rememberServices(result.services);
              } else if (request.method === 'services.list') {
                this.#rememberServices(result);
              } else if (request.method === 'service.describe') {
                this.#rememberServices([result], false);
              }

              request.resolve(result);
            } catch (error) {
              request.reject(error);
            }
          }
        } else {
          try {
            item.params = decode(item.params, this);
            if (item.method === 'services.added') this.#rememberServices([item.params]);
          } catch (error) {
            this.emit('error', error);
            continue;
          }

          if (item.method === 'references.retired') {
            this.#descriptors.delete(item.params.id);
            this.#instances.delete(item.params.id);
            this.#bound.delete(item.params.id);
            for (const subscription of this.#subscriptions.values())
              if (subscription.object === item.params.id) subscription.forget();
          }
          if (item.method === 'events.published') {
            this.#subscriptions.get(item.params.subscription)?.listener(item.params);
          }
          if (item.method === 'stream.error') {
            this.#subscriptions.get(item.params.subscription)?.onError?.(new RpcError(item.params));
          }
          this.emit('notification', item);
        }
      }
    });
    socket.addEventListener('close', () => {
      for (const request of this.#pending.values()) {
        request.reject(new Error('Stagehand connection closed; operation outcome may be unknown'));
      }
      this.#pending.clear();
      for (const subscription of this.#subscriptions.values()) subscription.forget();
      this.#bound.clear();
      this.#descriptors.clear();
      this.#instances.clear();
      this.emit('close');
    });
  }

  request(method, params = {}, { timeoutMs = 10_000, signal } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = String(++this.#nextId);
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(
      () => fail(new Error('Request timed out; operation was not cancelled')),
      timeoutMs,
    );
    const abort = () => fail(signal.reason);
    const cleanup = () => {
      clearTimeout(timer);
      this.#pending.delete(id);
      signal?.removeEventListener('abort', abort);
    };
    const fail = (error) => {
      cleanup();
      reject(error);
    };
    signal?.addEventListener('abort', abort, { once: true });
    // Settle directly so a receipt and a subsequent retirement in the same
    // message keep their order. Chaining finally() would defer the receipt.
    this.#pending.set(id, {
      method,
      resolve(value) {
        cleanup();
        resolve(value);
      },
      reject: fail,
    });
    try {
      if (this.#socket.readyState !== this.#socket.OPEN)
        throw new Error('Stagehand is not connected');
      this.#socket.send(
        JSON.stringify({ jsonrpc: '2.0', id, method, params: encode(params, this) }),
      );
    } catch (cause) {
      fail(Object.assign(new Error(cause.message, { cause }), { submitted: false }));
    }
    return promise;
  }

  listServices() {
    return this.request('services.list');
  }

  #rememberServices(descriptors, listed = true) {
    for (const descriptor of descriptors) {
      const { id, contract, version, label, tool } = descriptor;
      normalizeOperationInfo(descriptor);
      const methods = tool ? {} : serviceMethods(descriptor);
      const previous = this.#descriptors.get(id);
      if (previous) {
        previous.listed ||= listed;
        if (
          !!tool !== !!previous.tool ||
          contract !== previous.contract ||
          version !== previous.version ||
          !isDeepStrictEqual(methods, previous.methods)
        )
          previous.conflict = true;
        continue;
      }
      this.#descriptors.set(id, {
        id,
        contract,
        version,
        label,
        tool,
        operations: [...descriptor.operations],
        listed,
        methods,
        descriptor,
      });
    }
  }

  hasService(id) {
    return this.#descriptors.has(id);
  }

  #listed(label, isTool = false) {
    let match;
    for (const entry of this.#descriptors.values()) {
      if (!entry.listed || !!entry.tool !== isTool || entry.label !== label) continue;
      if (match) throw new Error('Ambiguous service: ' + label);
      match = entry;
    }
    return match;
  }

  service(label) {
    const entry = this.#listed(label);
    return entry && this.serviceById(entry.id);
  }

  #spectator() {
    let match;
    for (const entry of this.#descriptors.values()) {
      if (!entry.listed || entry.tool || !isSpectator(entry)) continue;
      if (match) throw new Error('Ambiguous spectator. Select a service by label or ID.');
      match = entry;
    }
    if (!match) throw new Error(`No listed Spectator v${spectatorVersion} service`);
    return this.serviceById(match.id);
  }

  spectate(options) {
    return this.#spectator().spectate(options);
  }

  async spectateOnce(options) {
    return this.#spectator().spectateOnce(options);
  }

  serviceById(id) {
    const entry = this.#descriptors.get(id);
    if (!entry) return undefined;
    if (!this.#instances.has(id)) {
      this.#instances.set(
        id,
        entry.tool && Object.hasOwn(tools, entry.label)
          ? tool(this, entry)
          : gameService(this, entry),
      );
    }
    return this.#instances.get(id);
  }

  #tool(name) {
    const entry = this.#listed(name, true);
    return entry && this.serviceById(entry.id);
  }

  get scene() {
    return this.#tool('scene');
  }
  get input() {
    return this.#tool('input');
  }
  get object() {
    return this.#tool('object');
  }
  get screen() {
    return this.#tool('screen');
  }
  get script() {
    return this.#tool('script');
  }
  get runtime() {
    return this.#tool('runtime');
  }
  get recorder() {
    return this.#tool('recorder');
  }
  get conditions() {
    return this.#tool('conditions');
  }

  reference(id, descriptor) {
    if (!descriptor) return nativeObject(new RemoteObject(this, id));
    this.#rememberServices([descriptor], false);
    return this.#bind(this.#descriptors.get(id));
  }

  #bind(entry) {
    const { id, contract } = entry;
    const remote = this.serviceById(id);
    const binding = this.#bindings.get(contract);
    if (!binding || entry.tool || mismatch(binding, entry)) return remote;
    if (this.#bound.has(id)) return this.#bound.get(id);

    const wrapped = binding.bind(remote, entry.descriptor);
    if (wrapped && typeof wrapped.then === 'function') {
      Promise.resolve(wrapped).catch(() => {});
      throw new TypeError('A binding must synchronously return an object');
    }
    if (wrapped === null || typeof wrapped !== 'object') {
      throw new TypeError('A binding must synchronously return an object');
    }
    const previous = wrappedObjects.get(wrapped);
    if (previous && previous !== remote) {
      throw new TypeError('A binding cannot reuse an instance for a different service');
    }
    wrappedObjects.set(wrapped, remote);
    this.#bound.set(id, wrapped);
    return wrapped;
  }

  async startWaitUntil(params) {
    if (!this.conditions) throw new Error('Conditions unavailable');
    return controlledAction(this.conditions, 'wait_until', budgets(params));
  }

  async waitUntil(params) {
    return (await this.startWaitUntil(params)).finished;
  }

  async subscribe(object, event, listener, { signal, onError } = {}) {
    signal?.throwIfAborted();
    const subscription = 's' + ++this.#nextId;
    const forget = () => {
      signal?.removeEventListener('abort', abandon);
      return this.#subscriptions.delete(subscription);
    };
    const stop = async () => {
      if (forget()) await this.request('events.unsubscribe', { subscription });
    };
    const abandon = () => stop().catch(() => {});
    this.#subscriptions.set(subscription, { object, listener, onError, forget });
    try {
      const ready = await this.request(
        'events.subscribe',
        { id: object, event, subscription },
        { signal },
      );
      if (ready !== true) throw new Error('Expected subscription acknowledgment');
      signal?.throwIfAborted();
      signal?.addEventListener('abort', abandon, { once: true });
      return stop;
    } catch (error) {
      // A lost reply may have left a live subscription. An explicit refusal did not.
      if (error instanceof RpcError) forget();
      else abandon();
      throw error;
    }
  }

  close() {
    this.#socket.close();
  }
}

// The game owns its named bindings. Additional caller bindings can coexist with them.
export function defineGame({ address, services, root, setup }) {
  if (root !== undefined && !Object.hasOwn(services, root))
    throw new TypeError('Unknown root binding: ' + root);

  return async (url = address, options = {}) => {
    const client = await connect(url, {
      ...options,
      services: { ...options.services, ...services },
    });
    try {
      const game = root === undefined ? client : client.services[root];
      if (!game) {
        const binding = services[root];
        const contract = binding.contract ?? root;
        const label = binding.label ?? contract;
        const available = client.session.services.filter((s) => !s.tool);
        const entry = available.find((s) => s.label === label);
        const reason = !entry
          ? 'missing ' +
            label +
            '. Available services: ' +
            (available.map((s) => s.label).join(', ') || 'none')
          : entry.contract !== contract
            ? 'found ' + entry.contract
            : (mismatch(binding, { ...entry, methods: serviceMethods(entry) }) ??
              'conflicting service descriptors');
        throw new Error(contract + ' v' + binding.version + ' missing or incompatible: ' + reason);
      }

      await setup?.(game, options);
      return game;
    } catch (error) {
      client.close();
      throw error;
    }
  };
}

// Game clients can replace connect while re-exporting the tools connector.
export { connect as connectStagehand };

export async function connect(
  address,
  { timeoutMs = 10_000, WebSocket: Socket = globalThis.WebSocket, ...options } = {},
) {
  // A URL constructor error can include the full input, including the secret.
  if (!URL.canParse(address)) throw new TypeError('Invalid Stagehand URL');

  const base = new URL(address);
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new TypeError('Stagehand address must start with http:// or https://');
  }

  if (base.pathname !== '/' || base.search || base.username || base.password) {
    throw new TypeError('Use the Stagehand base address without a path, query or user credentials');
  }

  let token;
  if (base.hash) {
    const match = /^#token=([^&#]+)$/.exec(base.hash);
    if (!match) throw new TypeError('Expected a single #token= fragment');

    try {
      token = decodeURIComponent(match[1]);
    } catch {
      throw new TypeError('Invalid encoding in Stagehand token');
    }
  }

  const rpc = new URL('/rpc', base.origin);
  rpc.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new Socket(rpc.href);
  let client;
  try {
    client = new StagehandClient(socket, options);
  } catch (error) {
    socket.close();
    throw error;
  }
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('Stagehand connection timed out'));
    }, timeoutMs);
    socket.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    socket.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(new Error('Cannot open Stagehand connection'));
      },
      { once: true },
    );
  });

  try {
    client.session = await client.request('session.hello', { token, protocol: protocolVersion }, { timeoutMs });

    return client;
  } catch (error) {
    socket.close();

    throw error;
  }
}

const identifier = /^[_\p{XID_Start}][\p{XID_Continue}]*$/u;
const reserved = new Set([
  'as',
  'and',
  'assert',
  'await',
  'break',
  'breakpoint',
  'class',
  'class_name',
  'const',
  'continue',
  'elif',
  'else',
  'enum',
  'extends',
  'for',
  'func',
  'if',
  'in',
  'is',
  'match',
  'namespace',
  'not',
  'or',
  'pass',
  'preload',
  'return',
  'self',
  'signal',
  'static',
  'super',
  'trait',
  'var',
  'void',
  'while',
  'when',
  'yield',
  'true',
  'false',
  'null',
  '_',
  'INF',
  'NAN',
  'PI',
  'TAU',
  'bindings',
  'evaluate',
]);

function expression(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${name} must be a nonempty GDScript expression`);
  }

  return value;
}

function record(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

export function gdPredicate(predicate, bindings = {}) {
  const observed = typeof predicate !== 'string';
  if (
    observed &&
    (!record(predicate) ||
      Object.keys(predicate).some((key) => !['value', 'matched'].includes(key)))
  ) {
    throw new TypeError('Expected a predicate string or {value, matched}');
  }

  const matched = expression(observed ? predicate.matched : predicate, 'matched');
  const value = observed ? expression(predicate.value, 'value') : null;
  if (!record(bindings)) {
    throw new TypeError('Bindings must be an object of named values');
  }

  if (Object.getOwnPropertySymbols(bindings).length) {
    throw new TypeError('GDScript binding names must be strings');
  }

  const aliases = Object.keys(bindings).map((name) => {
    if (!identifier.test(name) || reserved.has(name) || (observed && name === 'value')) {
      throw new TypeError(`Invalid or reserved GDScript binding name: ${name}`);
    }

    return `\tvar ${name}: Variant = bindings[${JSON.stringify(name)}]`;
  });

  const body = [
    ...aliases,
    ...(aliases.length ? [''] : []),
    ...(observed ? [`\tvar value: Variant = ${value}`] : []),
    `\treturn {"matched": ${matched}, "value": ${observed ? 'value' : 'null'}}`,
  ];

  return {
    source: [
      'extends RefCounted',
      '',
      'func evaluate(bindings: Dictionary) -> Dictionary:',
      ...body,
      '',
    ].join('\n'),
    bindings,
  };
}
