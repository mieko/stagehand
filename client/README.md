# JavaScript client

Use the [Stagehand guide](../addons/stagehand/api.md) for a first tour.
This page covers writing a script that drives a game, then
[building a client](#service-bindings) for others to use.

## Connect

With the game's `client.mjs` beside your script, pass the connection URL
to `connectStagehand` to get the Stagehand tools and services directly:

```js
import { connectStagehand } from './client.mjs';

const game = await connectStagehand(url);
console.table(await game.listServices(), ['id', 'label', 'operations']);
```

The stock client's `connect` does the same thing. A game can provide its
own `connect` that returns a higher-level API instead.

Keep the connection open while you use its objects and subscriptions.
`game.session` is the initial snapshot. `game.listServices()` refreshes the
list. Call `game.close()` when you're done.

The client is a single ES module. The examples use Node.js. In a compatible
runtime without a global WebSocket, pass a constructor as
`connectStagehand(url, { WebSocket })`.

## Calling a game service

`game.service(label)` finds a service by its public name. An absent name
returns `undefined`. If several services share a name, use `game.serviceById(id)`
with an ID from the table instead.

The [inventory example](../addons/stagehand/README.md#publish-a-service)
publishes two methods:

```js
const inventory = game.service('Inventory');
await inventory.equip(2, 'sword');
await inventory.drop(2);
```

Methods with a [signature](../docs/protocol.md#registered-methods) take
positional arguments. Leave off trailing arguments to use defaults;
passing `undefined` explicitly is an error. Methods without a signature
take one optional object, for example `inventory.trade({ offer: 'map' })`.

`await inventory.describe()` lists the available operations. They're also
available on services returned by other calls. Use brackets for names
like `inventory['say-hi']('hello')`. If a name collides with a property
of the handle, use `inventory.invoke('observe', params)`.

## Interacting with controls

For [menu discovery](../addons/stagehand/api.md#find-and-click-a-button),
use `scene.query`. Ask for `visible_in_tree` rather than `visible` to account
for hidden parents. Some games use translation keys for button text.

Once you know the name, `scene.one` gives you a live handle or reports the
first two matching paths on ambiguity. To type into a field:

```js
const field = await game.scene.one({ name: 'PlayerName' });
await field.click();
await game.input.press({ key: 'A', text: 'a' });
await game.input.release({ key: 'A' });
```

## Waiting for a result

A method returns the game's immediate reply. For work that takes time,
choose the wait that matches what the game publishes:

- **A state that stays visible.** Use `waitFor` on a service that offers
  observations and a `changed` event. It subscribes before reading, so it
  also catches a state that's already visible.
- **A one-time result.** Use `perform` when the service returns an action ID
  and publishes a matching `completed` event. Use `start` instead if you
  need the ID before completion.
- **A precise physics tick.** Use [waitUntil or holdUntil](#wait-or-hold).
  A client-side state check can miss a brief change.

For example, wait for a match to be ready:

```js
const match = game.service('Table');
const state = await match.waitFor(s => s.ready, { timeoutMs: 5000 });
```

If the game publishes `completed` events with action IDs, submit a move
and wait for its result in one call:

```js
const result = await match.perform('play', { card });
```

Or split submission from completion. These are alternatives; don't
send the same move twice.

```js
const action = await match.start('play', { card });
console.log(action.id);
const result = await action.finished;
```

`perform` and `start` subscribe to `completed` before submitting, match the receipt's
`action` ID on that service and return the full terminal value, even if it
arrives before the reply. Check the game's status in that value. For a plain
RPC with no completion event, use `invoke`.

- The local wait defaults to 30 seconds. An accepted receipt can supply
  `completionTimeoutMs` starting at acceptance. An explicit `timeoutMs`
  instead bounds the whole wait, including setup. Individual RPCs still
  have a 10-second reply limit.
- Aborting before subscription readiness prevents submission. Aborting
  after submission stops waiting locally. Only tools with explicit controls
  can cancel the work itself.
- A lost result rejects with `error.submitted === true` and, if known,
  `error.action`. A host refusal retains its RPC code. Check the game's
  state before deciding what to do. Stagehand never replays a move.

## Subscriptions

For raw events, `await match.subscribe(name, listener, {signal, onError})`
returns a stop function. Install the listener before triggering the event.
Aborting also stops the subscription. `onError` receives event encoding errors.
`waitFor` and `perform` reject on a failed stream.

```js
const stop = await match.subscribe('changed', ({ value }) => console.log(value));
// Later, when you no longer need updates:
await stop();
```

Service events carry the published value. With `object.signals`, use the same
method on a native object to receive its signal arguments as an array.

## Spectating

If a game exposes a [Spectator service](../addons/stagehand/README.md#let-someone-watch),
you can watch even when all input comes from a human.

```js
for await (const frame of game.spectate()) {
  console.log(frame.view);
}
```

The first read returns the current view as soon as it's ready, even if the
game is idle. Later reads wait for a distinct view. For one change at a REPL:

```js
const frame = await game.spectateOnce({ timeoutMs: 15_000 });
if (frame) console.log(frame.view);
```

Both forms share progress per connection and live service. A one-shot wait
returns `null` on idle timeout (default 30 seconds) and keeps its place.
The iterator waits through idle periods. Break from the loop after a delivery,
or pass an `AbortSignal` to interrupt a pending read. Abort, disconnect and
service retirement reject a pending read. A new connection starts fresh.

Allow one outstanding wait per viewpoint. Fast updates can coalesce. Include a
public revision in the view if your game needs to indicate missed changes.
Observation sends no game actions. The host controls which other operations
the observer may use.

The convenience methods select a single listed Spectator v2. With multiple
viewpoints, use `game.service('RedTeam').spectate()`. A returned unlisted
viewpoint such as `await matches.watch(matchId)` works the same way.

## Input completion and cancellation

`startSequence()`, `startMouseMove()` and `startHoldUntil()` return acceptance plus
`finished`, `cancel()` and `getStatus()`. Their shorter forms `sequence()`,
`moveMouseTo()` and `holdUntil()` await the terminal result directly.

```js
const input = game.input;
const accepted = await input.startSequence({
  ticks: 120,
  events: [{ at_tick: 0, pressed: true, input: { action: 'move_forward' } }],
});
// ...other client-side work...
await accepted.cancel();
console.log(await accepted.finished);
```

Completion describes input execution, not gameplay success. A lost connection or
removed endpoint rejects `finished` if the terminal result was not received.
An RPC timeout does not cancel work. The client never retries mutations or
reconnects automatically; an uncertain action may already have happened.

For ordinary wheel scrolling, `await game.input.scroll({vertical: 2, position})` delivers
one press/release wheel pulse with factor 2. Positive factors scroll down/right;
negative scroll up/left. `horizontal` is optional. Coordinates follow the same
main-window event convention as mouse motion. This is native event injection,
not OS cursor movement or guaranteed pixel displacement.

## Wait or hold

With Conditions enabled, `game.waitUntil()` takes no input ownership. For a
game-provided check, use its registered name:

```js
const result = await game.waitUntil({
  until: { name: 'ready_to_play' },
  maxSimulationSeconds: 5,
});
if (result.reason === 'condition_matched') console.log(result.condition.value);
```

To compare a property, enable `object.read` too. Use the same condition with Input
when a key must be released on the matching physics tick:

```js
const player = await game.scene.one({ name: 'Player' });
const until = { object: player, property: 'climbing', equals: true };
await game.input.holdUntil({ hold: [{ key: 'W', physical: true }], until, maxSimulationSeconds: 5 });
```

`game.startWaitUntil(params)` gives you `finished`, `cancel()` and `getStatus()`.
One passive wait per connection can run alongside input. Inspect
`(await game.conditions.observe()).value` for names and
property/script support. A simulation limit can finish without a match.
See [conditions](../docs/protocol.md#conditions) for timing and results.

## GDScript predicates

`gdPredicate(predicate, bindings = {})` returns `{source, bindings}` for spreading
into `game.waitUntil()`, `game.input.holdUntil()` or their start variants.
Enable `script` and `conditions`. Add `input` for holds.
The helper generates complete GDScript;
the game compiles and runs it. This example assumes a live `capsule` reference:

```js
import { gdPredicate } from './client.mjs';

const accepted = await game.input.startHoldUntil({
  ...gdPredicate(
    {
      value: 'capsule.global_position.y',
      matched: 'value >= 1.5',
    },
    { capsule },
  ),
  hold: [{ key: 'W', physical: true }],
  maxSimulationSeconds: 3,
});
const result = await accepted.finished;
console.log(result.reason, result.condition?.value);
```

Use `game.input.holdUntil(params)` when you only need the final result.

The object form samples `value` once, then uses that local in `matched`. The
string form `gdPredicate('capsule.position.y >= 1.5', {capsule})` returns matched
with `value:null`, because no separate observation was requested. The game
requires a boolean; the helper does not coerce truthiness.

Named bindings become typed local variables inside each evaluator invocation.
Values remain normal native bindings, never source literals. Invalid identifiers,
GDScript reserved words and generated-name conflicts (`bindings`, `evaluate`, and
object-form `value`) are rejected. The engine remains the source compiler and
checks game-specific symbols. Use raw `{source,bindings}` for more involved
evaluators or other binding keys.

See [conditional input](../docs/protocol.md#conditional-input) for response sequences,
budgets, snapshots, cleanup and synchronous execution limits.

## Optional TypeScript bindings

**Using a game that ships types?** Save the linked `client.d.mts` and, if
offered, `stagehand.d.mts` beside `client.mjs`. Import the JavaScript file
as usual. No generation is needed.

**Writing against a running game without custom types?** Generate a local
snapshot of its listed services. This reads their signatures without
invoking any gameplay or downloading code.

Copy the game's connection URL. From a Stagehand checkout, with the URL in
`STAGEHAND_URL`, run:

```sh
printf '%s' "$STAGEHAND_URL" | node tools/types.mjs --out ./generated
```

Pass `--addon path/to/restricted/addon` to copy that distribution's trusted
client and declarations. Choose a fresh output directory. Keep private
service details out of any public bundle.

```ts
import { connect } from './generated/client.mjs';
import { services } from './generated/bindings.mjs';

const game = await connect(url, { services });
const inventory = game.services.inventory;
if (inventory) await inventory.drop(2);
game.close();
```

Generated bindings keep the host label, with a lower camelCase JS key for a
PascalCase label such as `Inventory`. If `inventory` also exists, each keeps
its original spelling. The snapshot covers unambiguous listed game services. Each lookup checks
the current instance's contract, version, required methods and signatures.
If they don't match the alias is `undefined`. `game.service(label)` stays
generic. Regenerate when the API changes.
For richer results and returned-only services, see [a game client](#a-game-client).

## Service bindings

The host in [Know who's asking](../addons/stagehand/README.md#know-whos-asking)
publishes a table under the name `Table`. To make it available as
`game.services.match`, give it a local name and specify the API you expect:

```js
const match = { label: 'Table', contract: 'Match', version: '1', requires: ['play'] };
const game = await connectStagehand(url, { services: { match } });
```

Here `label` picks the table, `contract` identifies the API and `requires`
lists the methods you depend on. By default the contract is the local key
and the label is the contract. If the service is absent or its API doesn't
match, `game.services.match` is `undefined`. If several services share the
label, the lookup throws. Pick an ID from `await game.listServices()` and
use `game.serviceById(id)`.

Omit `bind` to use the host's methods directly. Check optional methods
before calling them. See the [typed example](test/services.mts).

### A game client

Use `defineGame` to give players a single `connect` function. Set `root`
to return a particular service rather than the whole client. Re-export
Stagehand so `connectStagehand` still opens the tools directly.

```js
import { defineGame } from 'godot-stagehand';
export * from 'godot-stagehand';

export const connect = defineGame({
  services: {
    match: { label: 'Table', contract: 'Match', version: '1', requires: ['play'] },
  },
  root: 'match',
});
```

Now `const table = await connect(url)` returns the table itself. A missing
or incompatible root fails the connection. Close it with `table.client.close()`.

To combine several calls into one player action, add a `bind` function to
the `match` definition. For example, suppose `play` returns the previous
decision revision and only this move can advance it:

```js
function bind(remote) {
  return {
    client: remote.client,
    async play(card) {
      const { before } = await remote.invoke('play', { card });
      return remote.waitFor(state => state.ready && state.revision > before);
    },
  };
}
```

If other moves can advance the revision, use an [action ID](#waiting-for-a-result)
to identify the right result. The client caches the wrapper per live ID,
including services returned by other calls. A replacement gets a new wrapper.

`bind` runs synchronously. Use `setup(game, options)` on `defineGame` for
asynchronous initialization. It runs once before `connect` returns; an
exception closes the connection. Set `address` for a default URL. Callers
can pass extra bindings, but the game's bindings take precedence.

Use `createSpectator(waitFor, project)` to provide [`spectate` and `spectateOnce`](#spectating).
Pass a bound `waitFor` and a synchronous projection returning `null` while
unsettled or `{ key, view, ...details }`. Use a stable data value as the key.
Only the view and details go to the caller. Forward the wait options to
`remote.waitFor`, including `timeoutMs: null` for continuous observation.

See [bundling a game client](../addons/stagehand/README.md#bundle-a-game-specific-client)
to ship the module and its declarations with your game.
