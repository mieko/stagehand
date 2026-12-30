// A connection reflects the tools that this listener actually enables.
type Params = Record<string, unknown>;
type Stop = () => Promise<void>;
// The restricted builder supplies the selected feature names via declaration merging.
interface Distribution {}
type KnownFeature =
  | 'runtime'
  | 'scene'
  | 'screen'
  | 'input'
  | 'conditions'
  | 'script'
  | 'object.read'
  | 'object.write'
  | 'object.call'
  | 'object.signals'
  | 'record.properties'
  | 'record.methods';

export type Feature = Distribution extends { features: infer F } ? F & KnownFeature : KnownFeature;
type Enabled<Name extends KnownFeature, T, Absent = {}> = [Extract<Feature, Name>] extends [never]
  ? Absent
  : T;

export interface Descriptor {
  id: string;
  label: string;
  contract: string;
  version: string;
  tool?: boolean;
  operations: string[];
  operationInfo: Params;
  events: string[];
  conditions: string[];
}

type Scalar = 'bool' | 'int' | 'float' | 'string' | 'dictionary' | 'variant';
type ValueType = Scalar | { array: Scalar };
export interface Signature {
  parameters: { name: string; type: ValueType; optional: boolean }[];
  returns: ValueType | 'void';
}
export function isSpectator(descriptor: Descriptor): boolean;
export function serviceMethods(
  descriptor: Descriptor,
): Record<string, Signature | null | undefined>;

// A generated binding selects the existing handle without a custom wrapper.
declare const handle: unique symbol;
export interface MethodBinding<T extends RemoteService = RemoteService> {
  label?: string;
  contract: string;
  version: string;
  requires: readonly string[];
  signatures: Record<string, Signature | null>;
  readonly [handle]?: T;
}

export interface ServiceBinding {
  contract?: string;
  label?: string;
  version: string;
  requires?: readonly string[];
}
export interface Binding<T extends object = object> extends ServiceBinding {
  bind(remote: RemoteService, descriptor: Descriptor): T;
}
type Bindings = Record<string, Binding | ServiceBinding | MethodBinding>;
type Bound<B extends Bindings> = {
  readonly [K in keyof B]?: B[K] extends MethodBinding<infer T>
    ? T
    : B[K] extends Binding<infer T>
      ? T
      : RemoteService;
};

export interface ConnectOptions<B extends Bindings = {}> {
  timeoutMs?: number;
  WebSocket?: typeof WebSocket;
  services?: B & Bindings;
}

// Game clients can replace connect while re-exporting the tools connector.
export { connect as connectStagehand };

export function connect<B extends Bindings = {}>(
  address: string | URL,
  options?: ConnectOptions<B>,
): Promise<StagehandClient<B>>;

type Game<B extends Bindings, R> = R extends keyof B
  ? NonNullable<Bound<B>[R]>
  : StagehandClient<B>;

export function defineGame<
  B extends Bindings,
  R extends (keyof B & string) | undefined = undefined,
  A extends string | URL | undefined = undefined,
  Options extends object = {},
>(definition: {
  address?: A;
  services: B & Bindings;
  root?: R;
  setup?(game: Game<B, R>, options: ConnectOptions & Options): unknown;
}): <Extra extends Bindings = {}>(
  ...args: A extends undefined
    ? [address: string | URL, options?: ConnectOptions<Extra> & Options]
    : [address?: string | URL, options?: ConnectOptions<Extra> & Options]
) => Promise<Game<Omit<Extra, keyof B> & B, R>>;

export interface Observation<T = unknown> {
  id: string;
  value: T;
  clock: Params;
}
export interface Event<T = unknown> extends Observation<T> {
  event: string;
  subscription: string;
}
type Lifetime = { timeoutMs?: number; signal?: AbortSignal };
type ObservationWait = { timeoutMs?: number | null; signal?: AbortSignal };

declare class RemoteReference {
  constructor(client: StagehandClient, id: string);
  readonly client: StagehandClient;
  readonly id: string;
}
export interface SpectatorFrame<T = unknown> {
  view: T;
}
export interface Observer<F = SpectatorFrame> {
  spectate(options?: { signal?: AbortSignal }): AsyncGenerator<F, void, unknown>;
  spectateOnce(options?: Lifetime): Promise<F | null>;
}
export function createSpectator<T, F extends { key: unknown; view: unknown }>(
  waitFor: (match: (state: T) => boolean, options: ObservationWait) => Promise<T>,
  project: (state: T) => F | null,
): Observer<Omit<F, 'key'>>;

interface Events {
  subscribe<T = unknown>(
    event: string,
    fn: (event: Event<T>) => void,
    options?: { signal?: AbortSignal; onError?: (error: RpcError) => void },
  ): Promise<Stop>;
}

export interface RemoteService extends Events {}
export class RemoteService extends RemoteReference {
  readonly active: boolean;
  describe(): Promise<Descriptor>;
  observe<T = unknown>(options?: Lifetime): Promise<Observation<T>>;
  invoke<T = unknown>(operation: string, params?: Params, options?: Lifetime): Promise<T>;
  waitFor<T = unknown>(
    predicate: (value: T) => boolean | Promise<boolean>,
    options?: ObservationWait & { event?: string; read?: () => Promise<T> },
  ): Promise<T>;
  start<T = unknown>(operation: string, params?: Params, options?: Lifetime): Promise<Action<T>>;
  perform<T = unknown>(operation: string, params?: Params, options?: Lifetime): Promise<T>;
  condition(name: string): { service: RemoteService; name: string };
}

export interface Spectator extends Observer {}
export class Spectator extends RemoteService {}
export class RemoteObject extends RemoteReference {}
export interface RemoteObject
  extends
    Enabled<'object.signals', Events>,
    Enabled<'input', Clickable>,
    Enabled<'object.read', Readable>,
    Enabled<'object.write', Writable>,
    Enabled<'object.call', Callable> {}
interface Clickable {
  click?(): Promise<{ delivered: true; position: GodotValue }>;
}
interface Readable {
  get?<T = unknown>(property: string): Promise<T>;
  inspect?(): Promise<{
    class: string;
    properties: Params[];
    methods: Params[];
    signals: Params[];
  }>;
}
interface Writable {
  set?(property: string, value: unknown): Promise<unknown>;
}
interface Callable {
  call?<T = unknown>(method: string, ...args: unknown[]): Promise<T>;
}

export interface SceneQuery {
  root?: RemoteObject;
  name?: string;
  class?: string;
  internal?: boolean;
}
interface Scene extends RemoteService {
  current(): Promise<{ root: RemoteObject; scene: RemoteObject | null }>;
  /** Page through matches with offset and limit (default 100, maximum 1000).
   * include adds properties to rows. Use a smaller root if the search visits over 10,000 nodes.
   */
  query<K extends string = never>(
    params?: SceneQuery & { offset?: number; limit?: number } &
      Enabled<'object.read', { include?: readonly K[] }>,
  ): Promise<{
    nodes: Array<{
      node: RemoteObject;
      name: string;
      path: string;
      class: string;
      parent: RemoteObject | null;
      groups: string[];
    } & { [P in K]?: P extends 'visibleInTree' ? boolean : unknown }>;
    more: boolean;
  }>;
  find(query: SceneQuery): Promise<RemoteObject | null>;
  one(query: SceneQuery): Promise<RemoteObject>;
  all(query?: SceneQuery): Promise<RemoteObject[]>;
}

export interface Completion {
  action: string;
  status: string;
  reason: string;
  simulationSeconds: number;
  wallMs: number;
  condition?: {
    matched: boolean;
    value?: unknown;
    clock: Params;
    phase: 'physics_before';
    simulationSeconds: number;
  } | null;
  error?: { code: number; message: string };
}
export interface InputCompletion extends Completion {
  appliedTicks: number;
  inputsReleased: boolean;
  startedTick: number;
  finishedTick: number;
  responseStarted?: boolean;
  responseTicks?: number;
  position?: GodotValue;
  input: { heldInputs: string[]; syntheticPosition: GodotValue };
}
export interface Action<T = unknown> {
  readonly id: string;
  readonly status: 'accepted';
  readonly finished: Promise<T>;
}
export interface ControlledAction<T extends Completion = Completion> extends Action<T> {
  cancel(): Promise<unknown>;
  getStatus(): Promise<unknown>;
}

/** Conditions sample before unpaused physics steps. maxWallMs runs through pauses
 * and defaults to 10,000 ms (range 1–60,000).
 */
export type Wait = { maxSimulationSeconds: number; maxWallMs?: number } & (
  | {
      until:
        | { service?: RemoteService; name: string }
        | Enabled<
            'object.read',
            { object: RemoteObject; property: string; equals: boolean | number | string },
            never
          >;
    }
  | Enabled<'script', Script, never>
);
type Script = { source: string; bindings?: Params };
export type InputSpec =
  | { action: string; strength?: number; key?: never; button?: never }
  | {
      key: string;
      text?: string;
      physical?: boolean;
      shift?: boolean;
      ctrl?: boolean;
      alt?: boolean;
      meta?: boolean;
      button?: never;
      action?: never;
    }
  | { button: 'left' | 'middle' | 'right'; position?: GodotValue; key?: never; action?: never };
export interface Sequence {
  ticks: number;
  events?: { atTick: number; pressed: boolean; input: InputSpec }[];
  maxWallMs?: number;
}
type Hold = Wait & { hold: InputSpec[]; response?: Sequence };
type Move = { position: GodotValue; durationMs: number; from?: GodotValue };
type Press = { input: string; held: boolean; physicsTick: number };
type Delivery = { delivered: true; physicalCursorMoved: false; physicsTick: number };
export class Input extends RemoteService {
  actions(): Promise<{ actions: { name: string; deadzone: number; bindings: string[] }[] }>;
  click(params: { target: RemoteObject }): Promise<{ delivered: true; position: GodotValue }>;
  press(input: InputSpec): Promise<Press>;
  release(input: InputSpec): Promise<Press>;
  /** Press for one unpaused physics tick. */
  tap(input: InputSpec): Promise<InputCompletion>;
  scroll(params: {
    vertical?: number;
    horizontal?: number;
    position?: GodotValue;
  }): Promise<Delivery>;
  moveMouse(params: { position: GodotValue; relative?: GodotValue }): Promise<Delivery>;
  moveMouseTo(params: Move): Promise<InputCompletion>;
  sequence(params: Sequence): Promise<InputCompletion>;
  startSequence(params: Sequence): Promise<ControlledAction<InputCompletion>>;
  startMouseMove(params: Move): Promise<ControlledAction<InputCompletion>>;
}
export interface Input extends Enabled<'conditions', ConditionalInput> {}
interface ConditionalInput {
  startHoldUntil?(params: Hold): Promise<ControlledAction<InputCompletion>>;
  /** Hold local input. The condition selects what to watch, never who receives input. */
  holdUntil?(params: Hold): Promise<InputCompletion>;
}
type View = { viewport?: RemoteObject };
export class Screen extends RemoteService {
  viewports(): Promise<Array<{ viewport: RemoteObject; path: string; size: GodotValue }>>;
  dimensions(params?: View): Promise<{ viewport: RemoteObject; logicalSize: GodotValue }>;
  /** PNG bytes from the latest rendered viewport image. */
  capture(params?: View): Promise<{ image: Uint8Array; width: number; height: number }>;
}
type Read =
  | ({ object: RemoteObject } & (
      | { property: string }
      | { indexed: string }
      | Enabled<'record.methods', { method: string; args?: unknown[] }, never>
    ))
  | Enabled<'script', Script, never>;
interface Recorder extends RemoteService {
  inspect(read: Read): Promise<{ value: unknown }>;
  record(params: {
    tracks: (Read & { label?: string })[];
    phase?: 'physics' | 'process' | 'signal';
    source?: RemoteObject;
    signal?: string;
    everyN?: number;
    maxSamples?: number;
    maxSeconds?: number;
  }): Promise<Params>;
  stop(): Promise<Params & { count: number }>;
  read(params?: { offset?: number; limit?: number }): Promise<{
    samples: {
      index: number;
      elapsedUsec: number;
      physicsFrame: number;
      processFrame: number;
      callbackIndex: number;
      values: unknown[];
    }[];
    nextOffset: number;
    status: Params;
    offset: number;
  }>;
  discard(): Promise<unknown>;
}

interface Tools {
  readonly scene?: Scene;
  readonly input?: Input;
  readonly object?: RemoteService;
  readonly screen?: Screen;
  readonly script?: RemoteService & { evaluate<T = unknown>(params: Script): Promise<T> };
  readonly runtime?: RemoteService & { info(): Promise<Params> };
  readonly recorder?: Recorder;
  readonly conditions?: RemoteService;
}
interface PhysicsWaits {
  startWaitUntil(params: Wait): Promise<ControlledAction>;
  waitUntil(params: Wait): Promise<Completion>;
}
type DirectTools = Pick<Tools, Extract<Feature, keyof Tools>>;
export interface StagehandClient<B extends Bindings = {}>
  extends
    Observer,
    DirectTools,
    Enabled<'object.read' | 'object.write' | 'object.call', Pick<Tools, 'object'>>,
    Enabled<'record.properties', Pick<Tools, 'recorder'>>,
    Enabled<'conditions', PhysicsWaits> {}
export class StagehandClient<B extends Bindings = {}> {
  readonly services: Bound<B>;
  readonly session: {
    protocol: 2;
    physicsTicksPerSecond?: number;
    services: Descriptor[];
    features: Feature[];
    instance: string;
    engine: Params;
    clock: Params;
  };
  service(label: string): RemoteService | undefined;
  serviceById(id: string): RemoteService | undefined;
  listServices(): Promise<Descriptor[]>;
  request(method: string, params?: Params, options?: Lifetime): Promise<unknown>;
  on(event: 'notification' | 'close' | 'error', listener: (...args: any[]) => void): this;
  off(event: 'notification' | 'close' | 'error', listener: (...args: any[]) => void): this;
  close(): void;
}
export class GodotValue {
  constructor(native: Params);
  readonly type: string;
  readonly args: unknown[];
  readonly native: Params;
}
export class RpcError extends Error {
  readonly submitted?: true;
  readonly subscription?: string;
  code: number;
  data: unknown;
}
export function gdPredicate(
  predicate: string | { value: string; matched: string },
  bindings?: Params,
): { source: string; bindings: Params };
