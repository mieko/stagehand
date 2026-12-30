# Stagehand wire protocol

Use this reference to write a client in another language. For JavaScript,
start with the [Stagehand guide](../addons/stagehand/api.md).

## Wire protocol 2

Stagehand uses camelCase for its public operations and fields, including
`operationInfo`, `maxWallMs` and `appliedTicks`. Symbolic values such as
`condition_matched` keep their spelling. Godot property, method, signal and
action names, game service names and dictionary keys pass through verbatim.

1. Take the game's HTTP or HTTPS origin, switch the scheme to `ws` or
   `wss` and connect to `/rpc`. For example, `http://localhost:49152`
   becomes `ws://localhost:49152/rpc`. Omit the URL fragment.
2. Send `session.hello` within five seconds. If the connection URL includes
   `#token=…`, decode the token once as UTF-8 (a literal `+` stays `+`) and
   add it to `params` as `token`. Keep the URL private.
3. Read the returned services and features. Use a service's `id` for
   subsequent requests.

Use WebSocket version 13. The server rejects upgrades with an `Origin`
header. Each UTF-8 text message carries one JSON-RPC 2.0 message. Standard
frame lengths and fragmentation are supported up to 8 MiB per assembled
message. Binary messages and compression aren't supported.

A connection without a token starts with:

```json
{
  "jsonrpc": "2.0",
  "id": "1",
  "method": "session.hello",
  "params": { "protocol": 2 }
}
```

The result includes `protocol`, `instance`, `engine`, `clock`,
`physicsTicksPerSecond`, `features` and `services`. Each service has an
`id`, `label`, `contract`, `version`, `operations`, `operationInfo`, `events`
and `conditions`. Host tools also have `tool: true`. Service versions are
strings, independent of the wire version. Reusing a label doesn't revive a
retired ID.

For example, if the server lists an `Inventory` service with ID
`inventory-id` and an `equip` operation, call it like this:

```json
{
  "jsonrpc": "2.0",
  "id": "2",
  "method": "service.invoke",
  "params": {
    "id": "inventory-id",
    "operation": "equip",
    "params": { "slot": 2, "item": "sword" }
  }
}
```

The outer `id` matches the reply to your request. The inner `id` selects
the service. The innermost `params` contains the operation's arguments.

## Wire methods

| Method | Named parameters | Result |
| --- | --- | --- |
| `session.hello` | `protocol: 2`, optional `token` | Session snapshot |
| `services.list` | none | Current listed descriptors |
| `service.describe` | `id` | Descriptor |
| `service.observe` | `id` | `{id,value,clock}` |
| `service.invoke` | `id`, `operation`, optional `params: {}` | Operation result |
| `events.subscribe` | `id`, `event`, `subscription` | `true` when ready |
| `events.unsubscribe` | `subscription` | Whether removed |

A successful reply can mean the game accepted a request for later execution.
See [asynchronous operations](#asynchronous-operations).

| Notification | Payload |
| --- | --- |
| `services.added` | New listed descriptor |
| `references.retired` | `{id}` invalidates handles and subscriptions |
| `events.published` | `{subscription,id,event,value,clock}` |
| `stream.error` | `{method,subscription,id,code,message}` on event encoding failure. |

The client chooses a fresh `subscription` string (1–64 UTF-8 bytes) per
connection and routes events by that ID before sending `events.subscribe`.
The host rejects duplicate live IDs. Wait for acknowledgment before triggering
the operation. If the reply is lost, unsubscribe with the original ID.

A service publishes declared events explicitly. A same-named signal on its
owner stays separate. With `object.signals` a native reference can subscribe
to signals and receive the array of arguments. For unlisted services the host
sends retirement to peers that received the service even without subscriptions.
If a batch returns a reference and then retires it, the caller receives the
batch reply before the retirement notice. The host rejects further use of the
reference as soon as it retires.

## Spectator

For a service with `contract: "Spectator"` and `version: "2"`, subscribe to
`changed` before the first `service.observe`. Treat the event as a reason to
read again, not as the view itself. A null view means no position is ready.
Deliver distinct views and keep progress separately for each service ID.
See [hosting a spectator](../addons/stagehand/README.md#let-someone-watch)
and [watching from JavaScript](../client/README.md#spectating).

## Registered methods

For each game service, `operations` lists the available names. Optional
`operationInfo` entries are keyed by that public name. For example:

```json
{
  "operations": ["drop", "trade"],
  "operationInfo": {
    "drop": {
      "signature": {
        "parameters": [
          { "name": "slot", "type": "int" },
          { "name": "count", "type": "int", "optional": true }
        ],
        "returns": "void"
      }
    }
  }
}
```

JS `inventory.drop(2)` and `inventory.invoke('drop', { slot: 2 })` both
issue one `service.invoke` with `params: {slot: 2}`. Omit trailing optional
arguments to use host defaults. Explicit `undefined` is invalid.
Without a signature, `inventory.trade({ offer: 'map' })` passes the entire
parameter object, defaulting to `{}`. The host chooses the implementation
at registration. Only registered names are addressable.

Types are `bool`, `string`, `int`, `float`, `dictionary`, `variant` and
one-dimensional arrays such as `{"array":"string"}`. A `void` result is
`null`. Use `bigint` for integers outside the JS safe range. A Dictionary
may decode as a Map, and Variant includes the [wire values](#values).
A signature stays fixed for a service ID. Change IDs on replacement.

Handle members, inherited Object members, `then` and `toJSON` take precedence.
This includes `client`, `id`, `active`, `describe`, `observe`, `invoke`,
`subscribe`, `waitFor`, `condition`, `start` and `perform`. Use `invoke` for
collisions. A named call returns the raw reply. Use `perform` explicitly for
an action that completes via an event. If an invocation ran but its reply
could not be encoded, the error carries `data.submitted: true`
(`error.submitted` in JS). The action may have taken effect. Never retry
automatically.

## Asynchronous operations

Use `waitFor` for observable state. Publish `changed` when clients should
read again. The first read happens after subscription, so a persistent
decision can already be visible. The game decides what counts as a new
decision and owns any revision or recovery information.

For a one-shot result, declare `completed` and return
`{action, status:"accepted", completionTimeoutMs?}` from the operation.
Choose a nonempty string `action` unique for that service lifetime. Publish
the terminal value with the same `action` and a game-defined outcome on that
service. It may arrive before the RPC reply. The JS client offers `start`
for acceptance and `perform` for the result. Stopping the wait cannot undo
the operation. Input and Conditions allow their wall budget plus ten seconds
for completion delivery.

## Tools

Use `service.invoke` on a tool's ID with an advertised operation.

| Tool | Operations |
| --- | --- |
| `runtime` | `info()` and observation report engine, directories, display, scene and clock state |
| `scene` | `current()`, `query({root?,name?:glob,class?:nativeClass,internal?:false,offset?:0,limit?:100,include?:string[]})` |
| `object` | `object.read` gives `inspect({target})` and `get({target,property})`. `object.write` adds `set({target,property,value})`. `object.call` adds `call({target,method,args?})`. |
| `screen` | `viewports()`, `dimensions({viewport?})`, `capture({viewport?})`, `captureChunk({capture,offset})` |
| `conditions` | `waitUntil(params)`, `status({action})`, `cancel({action})`. Observe `{names,property,script}`. |
| `script` | `evaluate({source,bindings?:{}})` |
| `input` | `actions`, `click`, `press`, `release`, `moveMouse`, `moveMouseTo`, `scroll`, `sequence`, `status`, `cancel`. `conditions` adds `holdUntil`. |
| `recorder` | `inspect`, `record`, `stop`, `read`, `discard`. See [recording](recording.md). |

Runtime `engine` metadata uses ordinary string keys and includes `name`, `major`,
`minor` and `patch` alongside Godot's remaining version fields. `saveDirectory`
is the current game's user-data directory. Scene queries accept limits up to
1,000 and fail explicitly beyond 10,000 visited nodes; use a smaller root for a
large tree. Separate pages are live queries, not a retained tree snapshot.

`scene.query` returns `{nodes, more}`. Each row has `node`, `name`, `path`,
`class`, `groups` and `parent`. With `object.read` enabled on the listener,
`include` adds named properties to those rows. It runs ordinary getters on
the returned page. Missing properties are omitted. Structural fields keep
their original meanings. Empty names and `$ref`, `$godot` and `$dictionary`
are invalid. For CanvasItem and Node3D, `visibleInTree` gives effective
tree visibility including ancestors. It cannot tell you about occlusion.
Other nodes omit this field. Read a script property of the same name
directly with `node.get('visibleInTree')`.
Filter the returned rows on the client.

Reflected access follows actual live references, including ordinary non-exported
GDScript fields in a release build. Native argument names/defaults/type information
can be reduced in release builds. Calls validate known signatures and argument
counts; missing native signature information limits validation. A method may report
its own failure through logs or return null.
Generic property getters and method calls may have side effects. Object construction
via the value codec is disabled; reflected calls can still reach filesystem and process APIs.
The registration argument `listed` controls listing, not authorization.
Known handles can use their declared operations/events whether listed or not.

### Runtime GDScript

`script.evaluate({source,bindings?:{}})` accepts complete GDScript with an
`evaluate(bindings)` method taking one Dictionary or Variant argument. Its native
base must derive from RefCounted and its constructor must accept no arguments.
Source compiles once per request; there is no persistent namespace or script cache.
The result uses the ordinary value codec, including null and live object references.
New RefCounted results still need a game owner to outlive the request.

```gdscript
extends RefCounted

func evaluate(bindings: Dictionary) -> Variant:
	return bindings.capsule.global_position
```

Bindings are decoded data and live object references, retained for the call or
bounded input operation. Their containers are mutable; source owns validity checks
such as `is_instance_valid`. Returned object references remain live handles,
not snapshots of object state.

Callbacks must return synchronously. Direct coroutine results are rejected; this
does not cancel unrelated coroutines or undo side effects. Initialization also
executes code. Neither compilation nor execution is a sandbox or a preemptible job:
a non-returning callback blocks the main thread, listener and wall-time cleanup.
Compilation/signature failures return invalid-parameter errors. Runtime faults
may log and default-return, including apparently valid results after an inner
failure; there is no general exception catcher. Invalid source can pause an
attached editor debugger under its normal break behavior.

### Values

- JSON primitives, arrays, and ordinary string-key dictionaries remain JSON.
- `{"$ref":"opaque-id"}` follows a live native reference. A service adds
  `"$service"` with its descriptor. Return either as `{"$ref":"opaque-id"}`.
  A service reference never stands in for its owner.
- `{"$godot":"i:9223372036854775807"}` preserves a signed 64-bit integer;
  JS receives BigInt. Unsafe numbers must be sent as BigInt, not rounded JS numbers.
- `{"$godot":"f:inf"}`, `f:-inf`, `f:nan` preserve scalar nonfinite floats.
- StringName and NodePath use Godot's `sn:` / `np:` scalar prefixes.
- Math and packed values use Godot JSON native value encoding, e.g.
  `{"$godot":{"type":"Vector2","args":[12,34]}}` or Transform3D's 12 components.
  JS receives `GodotValue` with `.type`, `.args`, and `.native`.
- Nonstring dictionary keys and reserved `$ref`/`$godot`/`$dictionary` keys use
  `{"$dictionary":[[key,value],...]}`; JS receives Map.

Supported native values are vectors, rects, transforms, Plane, Quaternion, AABB,
Basis, Projection, Color, and Godot packed arrays. Native components must be finite
numbers within ±(2^53−1) (packed strings must be strings). PackedInt64 elements beyond
the safe JSON range are rejected rather than rounded; use an ordinary array of
BigInts instead. Callable, Signal, RID, arbitrary constructed objects, cycles,
oversized values, and invalid native encodings fail explicitly.

### Input and bounded execution

An input descriptor selects one InputMap action, key or mouse button.
Use `actions()` to discover names and bindings. A named action works across
key remaps and can also trigger an action with no physical binding.
Use a key or mouse event to exercise the binding itself.

| Example                                   | Meaning                                                                    |
| ----------------------------------------- | -------------------------------------------------------------------------- |
| `{action: 'move_forward', strength: 0.7}` | An existing InputMap action. Strength defaults to 1.                       |
| `{key: 'W', physical: true}`              | A physical key. Key names use logical keys by default.                     |
| `{key: 'A', ctrl: true}`                  | A key with a modifier flag. Available flags are shift, ctrl, alt and meta. |
| `{button: 'left', position: vector2}`     | Left, right or middle mouse button at an optional position.                |

An optional single character, e.g. `{key: 'A', text: 'a'}`, supplies the key
event's Unicode value for a focused text field. Use the same key for release.
Keys have no automatic repeat or IME composition. Modifier flags
are not separate held modifier-key events. InputEventAction, InputEventKey, and
InputEventMouseButton go through `Input.parse_input_event` and buffered-event flush,
updating Input state and delivering events to normal consumers. Named action
injection does not synthesize its bound physical key. Gamepad/touch are absent.

Standalone presses survive their responses until matching release, connection
loss, endpoint removal, or bridge shutdown. A sequence owns only its own holds;
it cannot modify a separately held matching input. There is one external Input
writer while holds or an operation are active. Other connections may observe but
cannot steal/cancel it. Input is the real global singleton: synthetic and physical
events can conflict on the same controls. This is not per-character arbitration.

`sequence` accepts 1–3600 physics ticks, at most 256 events, and a 1–60000ms wall
budget (default 10000ms). Each event is `{atTick,pressed,input}`; offsets are
zero-based and inside the sequence. Equal-offset events execute in supplied order.
The next physics callback applies offset zero; the endpoint's priority is -10000,
before ordinary default-priority gameplay nodes. Completion occurs at the following
boundary after the requested last gameplay tick. Scene pause stops advancement;
network handling, cancellation, and wall-budget cleanup continue. Completion
releases sequence-owned holds, preserving separate standalone holds.

`click({target})`, also available as `await node.click()`, takes a live
main-window Control reference. It moves to the transformed center and requires
Godot to report that exact Control as hovered before sending a left press and
release. Target the actual hitbox when a child handles input. A rejected click
can still move the pointer. Hidden or disabled buttons, a held left button and
active scheduled input prevent the click. The result `{position, delivered}`
confirms event delivery. Observe the game to confirm what happened.

`moveMouse` delivers an immediate motion event. Position defaults to the last
synthetic position, initially the viewport's polled cursor. Relative defaults zero;
the caller controls both fields independently. Coordinates are main-window
input-event coordinates; relative is copied into both `relative` and
`screen_relative`. Godot applies the receiving viewport's input transform. A
Control's global rectangle uses logical viewport units: transform its center with
the root viewport's `get_final_transform()` to obtain an input position.
Physical desktop coordinates and OS cursor movement are separate; no automatic
monitor/DPI conversion is supplied.
Mouse button events default to the same synthetic position. Motion carries the
current button mask, so a held button can be dragged.

`scroll` takes signed `vertical` and/or `horizontal` wheel factors in -100..100
(at least one nonzero). Positive means down/right. Optional `position` uses the
same main-window event coordinates as mouse movement. Each nonzero axis delivers
a native wheel-button press/release pair with `factor = abs(amount)`; this is not a
pixel-distance or touchpad-pan contract. The receiving control determines scroll
distance. It preserves independently held buttons, shares Input writer ownership,
and refuses during an active scheduled input operation. It does not move the OS cursor.
The JS convenience is `input.scroll({vertical: 1, position})`.

`moveMouseTo` takes a finite Vector2 destination and a `durationMs` of 1–60000. It uses
linear wall-time interpolation inside Godot, once per process callback, with a final
exact-destination event. Origin is optional `from`, otherwise the synthetic position
above. It works for paused UI, shares Input ownership and cancellation, and preserves
separately held buttons. The runtime allows duration+1000ms wall budget; a stall
beyond that fails rather than claiming arrival. Sample count depends on frame rate.
No RPC is needed for intermediate positions.

On macOS, motion/position events reach `_input` and GUI hit testing, while the main
viewport's `get_mouse_position()` still uses DisplayServer's OS pointer. The addon
does not warp that pointer. `absoluteCursorPolling:false` and
`physicalCursorMoved:false` communicate this limitation. Scripts that poll cursor position
need game-side support for synthetic positions. Secondary-window routing is not implemented.

Scheduled input operations return `{action,status:"accepted",completionTimeoutMs}` and later publish one
`completed` event containing action identity, terminal status, reason, wall time,
applied physics ticks, simulation seconds, release status, and final Input state. Mouse results also
include position, duration, and sample count. Terminal reasons are:
`sequence_exhausted`, `destination_events_delivered`, `requested`,
`connection_closed`, and `wall_time_budget`. They describe execution, not gameplay
success. `status` retains the active action and latest terminal result only.
Disconnect cancels active work and releases all connection-owned holds. The client
rejects waiting promises when the connection or endpoint disappears; it does not
pretend to know an unreceived terminal outcome.

### Conditions

`conditions.waitUntil` waits in Godot without claiming Input. Both waits and
holds require a positive finite `maxSimulationSeconds` and accept
`maxWallMs` (1–60000, default 10000). Supply exactly one condition:

- `until: {service: {"$ref":"id"}, name: "ready"}` uses that service's predicate.
  Retiring the service ends the wait. In JS use `until: match.condition('ready')`.
- `until: {name: "readyToPlay"}` picks a
  [game-provided predicate](../addons/stagehand/README.md#let-clients-wait-for-a-condition).
  A boolean becomes both the match and value. The host can instead return
  `{matched: bool, value: Variant}`.
- `until: {object: player, property: "climbing", equals: true}` requires `conditions`
  and `object.read`. Compare one listed property with a boolean, number or string.
  Numbers compare by value and StringName compares as text. An expired reference
  or incompatible value fails the operation. The sample reports the actual value.
- `source` and optional `bindings` require Script. The evaluator must return
  `{matched: bool, value: Variant}` on every call.

Sampling happens before ordinary gameplay physics. The first sample may match
immediately, including on state that predates the request. To wait for a *new*
decision use an action ID or revision in a game-specific check. Both operations
use the pause, timeout and match ordering described below.

A passive wait rejects `hold` and `response`. Subscribe to `completed` before
calling `waitUntil`. Acceptance returns `{action, status: "accepted", completionTimeoutMs}`. The
completion includes `action`, `kind`, `status`, `reason`, `condition`, `simulationSeconds`
and `wallMs`. Check `reason === "condition_matched"` before acting. Each connection
owns one pending wait and can query its active or last result. Disconnect drops
that connection's wait. The JS client offers `game.startWaitUntil(params)` and
`game.waitUntil(params)`, when `conditions` is enabled.

### Conditional input

`input.holdUntil` accepts the same [conditions](#conditions) and budgets plus
`hold` (1–256 input descriptors) and optional `response:{ticks,events}`.
Scripted holds require all three features, `input`, `conditions` and `script`.

Preparation and input validation precede acceptance and pressing. Input reserves
its existing writer for the whole accepted action, refusing independently held
matching inputs. The first unpaused callback evaluates before pressing: an
immediate match never presses the initial inputs. Otherwise those inputs remain
held until the predicate matches, its simulation limit is reached, or work ends.

Evaluation runs at Input's pre-gameplay physics priority (-10000), seeing the
previous movement result before ordinary default-priority game callbacks. This
is not post-animation/IK or continuous threshold detection. Simulation time is
counted at the boundary following each issued interval, including an interval
just before a pause. While paused, no new interval or predicate evaluation runs.
A match wins at the first boundary reaching/exceeding the simulation limit;
otherwise false ends normally. A nonintegral bound can overshoot by one interval.

On match, initial owned holds release before response offset-zero events at that
same boundary. The optional response uses existing finite sequence rules and
retains the same action identity. Completion waits for its requested intervals,
then releases its holds. The simulation limit covers only waiting/holding;
the independent wall budget covers the whole action, including response and pause.
Wall expiry suppresses response even after a slow callback returns true.

The usual accepted/completed, status and cancellation interface applies. Reasons:
`condition_matched`, `simulation_time_limit` (both completed), `predicate_failed`
or `unsupported_result` (failed), plus existing wall/disconnect/cancel reasons.
Normal completion is not assertion or gameplay success.

Terminal results add `condition:{matched,value,clock,phase,simulationSeconds}`
(null if never evaluated), `responseStarted`, and `responseTicks`. Condition
phase is `physics_before`; the ordinary clock keeps its coarse physics/process
phase. The latest observation is retained through response/cancellation, with
container values captured at evaluation time. If value encoding fails or the
completion event exceeds the message limit, completion instead reports
`unsupported_result`, an `error:{code,message}`, and condition metadata without
the unrepresentable value.

`responseStarted` means the response phase was entered, not that it finished.
Overall completion tick/time and Input state are distinct from the condition's
sample clock/time.

The JS helpers are `input.startHoldUntil(params)` (accepted action plus finished
promise/cancel/status) and `input.holdUntil(params)` (wait for completion).
[`gdPredicate`](../client/README.md#gdscript-predicates) optionally generates source;
raw source and the same wire operations are available to any language.

### Observations, images, and limits

Observation/event clocks include instance, observed current-scene generation,
physics tick, process frame, rendered-frame counter, main-loop phase, and monotonic
microseconds as a string. Scene generation increments when a clock read observes a
different current scene; it is not a content-mutation counter or universal reset ID.
Physics counters can advance while gameplay is paused. Scheduled-input simulation
seconds accumulate the actual callback deltas; deterministic commands do not make
Godot physics deterministic.

#### Screenshots

Screen capture returns the last available viewport image through ordinary rendering
APIs. Render/physics counters are sampled at readback; the image is not guaranteed
to be an atomic snapshot of another observation or the current physics tick.
Dimensions are viewport/texture pixels, not physical monitor dimensions. Headless
no-render capture returns unavailable. The root window is the default viewport.

Small captures return a PNG in `base64` alongside metadata. A PNG over 5 MiB
returns the same metadata with `byteLength` in place of `base64`. Call
`captureChunk({capture, offset})` starting at offset 0, decode each chunk's
`base64` separately, and continue at its `nextOffset` until `byteLength`.
Stagehand keeps the latest large capture per connection until its final chunk
is read or the connection closes. A PNG over 32 MiB returns a resource-limit
error. The JS `screen.capture()` helper returns the complete PNG as a Buffer in
both cases and serializes captures on a connection. Wire callers should finish
reading one large capture before requesting another.

#### Limits

| Resource | Limit |
| --- | --- |
| Connections | 8 |
| Authentication deadline | 5 seconds |
| Message (either direction) | 8 MiB |
| Requests per batch | 64 |
| WebSocket frames parsed per peer per engine frame | 64 |
| Subscriptions per connection | 128 |
| Value nesting depth | 16 |
| Collection or native argument array | 1,024 entries |
| Scene query | 10,000 visited nodes, 1,000 matches per page |
| Viewport list | 100 entries |

Screenshots and expensive getters can still block a frame.

Event delivery/backpressure failure closes the connection (1011). Obtain fresh
observations after reconnecting; there is no replay or durable event history.

#### Errors

JSON-RPC `-32700` parse, `-32600` invalid request, `-32601` unknown method,
`-32602` invalid params; addon `-32001` auth, `-32002` version, `-32004` stale/unknown
handle or action, `-32010` unsupported value/resource limit, `-32020` no rendered
image, `-32030` Input conflict. Empty/nested/oversized batches are rejected.
Notifications have no response. Batches have no portable ordering/atomicity promise;
use a bounded Input operation for timed ordering. Request timeout is uncertainty,
not cancellation.
