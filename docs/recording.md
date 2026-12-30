# Property recording

If a character's foot slips for two frames, polling from a script can
miss it. Stagehand samples inside Godot and lets you retrieve the data
afterwards. Choose the sampling point that matches what you want to see:

- **Physics:** compare position and velocity on successive movement ticks.
- **Process:** follow changes between rendered frames.
- **Signal:** sample on `skeleton_updated` to see the result of Skeleton3D
  modifiers rather than a pose still being solved.

## Capture and retrieve

This example uses the [JavaScript client](../client/README.md#connect)
with `scene` and `record.properties` enabled. Pick the body in your scene:

```js
const { recorder } = game;
const body = await game.scene.one({ class: 'CharacterBody3D', name: 'Player' });
```

Start recording, then reproduce the movement in the game:

```js
await recorder.record({
  tracks: [
    {object: body, property: 'global_position', label: 'position'},
    {object: body, property: 'velocity', label: 'velocity'},
  ],
  phase: 'physics', every_n: 2, max_samples: 600, max_seconds: 15,
});
```

Stop and read the samples in pages. `stop()` also works if a limit
already ended the capture.

```js
const status = await recorder.stop();

let offset = 0;
const samples = [];
do {
  const page = await recorder.read({offset});
  samples.push(...page.samples);
  offset = page.next_offset;
} while (offset < status.count);

const positions = samples.map(row => row.values[0].args);
console.table(positions.slice(0, 10));
```

The bridge holds **one recording shared by all clients**. Disconnecting
doesn't stop it. Check `status` for the reason it stopped and save what
you need before calling `await recorder.discard()`. Until then, another
recording can't start.

Each row contains `index`, `elapsed_usec`, `physics_frame`, `process_frame`,
`callback_index`, and `values` in track order. `status.started_usec + elapsed_usec`
is a monotonic engine timestamp. Native vectors/transforms use the ordinary value
codec (`GodotValue` in JS). All tracks are read sequentially at the same callback;
this is not atomic sampling across getters with side effects.

`read()` during capture returns the samples so far. `stop()` takes no
final sample. To wait for an automatic stop, subscribe to `stopped` before
starting. `(await recorder.observe()).value` returns the current status.

## Readings

Each track chooses exactly one selector; `label` is optional. The same spec works
with `recorder.inspect(spec)`, returning `{value, access}` without starting capture.

| Selector | Meaning |
| --- | --- |
| `{object, property: 'global_position'}` | Native property read, including nullable properties. |
| `{object, indexed: 'global_transform:origin'}` | Godot `get_indexed`, using a cached property path. No node traversal or custom expression parser. Null leaves are rejected because Godot cannot distinguish missing paths from legitimate null values. |
| `{object, method: 'get_bone_global_pose', args: [index]}` | Requires `record.methods`. Calls a method at each sample; arguments default to `[]`. The pose is skeleton-relative. |
| `{source, bindings, label}` | A scripted reading, available when `script` is selected too. |

Names and property paths are bound once, up to 128 characters. Method argument
data is snapshotted and reused; it cannot contain live objects. Reflection validates
known signatures, not domain constraints such as bone-index validity. Typed container
parameters require matching native types; the wire codec does not preserve typed
Array/Dictionary declarations. No contents-based type coercion is performed.

For AnimationTree, read `parameters/...` on the actual tree instance, not its
shared AnimationNode resource. Dynamic owners must call
`notify_property_list_changed()` when their properties change. Property/script
changes invalidate native bindings; lost targets stop capture visibly.

Script readings use the same [GDScript evaluator](protocol.md#runtime-gdscript):

```js
const source = `extends RefCounted

func evaluate(bindings: Dictionary) -> float:
    return bindings.body.velocity.length()
`;
await recorder.record({
  tracks: [{source, bindings: {body}, label: 'speed'}],
  phase: 'physics', max_samples: 600,
});
```

Each evaluator is compiled and instantiated once per track. Setup evaluates
each reading once to report its initial type; subsequent evaluations
run only on selected callbacks. Script tracks keep ordinary mutable bindings and
own validity checks such as `is_instance_valid`. Recorder-owned evaluator/binding
references are released when capture stops; source can retain references elsewhere.
Status retains labels/type metadata, not script
source or bindings.

Use synchronous, read-only getters. See [permissions](security.md) before
enabling method or script tracks. The recorder cannot infer purity,
catch arbitrary GDScript VM faults, or preempt a blocked getter/script. A getter
that stops or replaces capture cannot append its interrupted row to either capture.

## Sampling and limits

| Option | Behavior |
| --- | --- |
| `phase: 'physics'` (default) | Late physics callback, priority 2147483647. Follows lower-priority callbacks in the same main-thread group, not a physics-server completion barrier. |
| `phase: 'process'` | Late process callback at the same priority. Does not guarantee animation/IK completion or ordering across thread groups. |
| `phase: 'signal', source, signal` | Sample synchronously on an existing zero-argument signal. Use `skeleton_updated` for completed Skeleton3D modifications. |
| `every_n` | Callbacks 0, N, 2N, etc.; default 1, range 1–10000. Skipped callbacks invoke no readings. |
| `max_samples` | Default 3600, range 1–10000; 1–32 tracks. |
| `max_seconds` | Default 60, range 0.001–600; monotonic wall time, monitored while paused. |
| Data budget | 16 MiB conservatively charged against wire size; at most 64 KiB per row. Preallocated storage overhead is additional. |
| `read({offset, limit})` | Defaults 0/32; at most 32 rows, keeping pages below the transport message limit. |

Callbacks continue while paused and may sample unchanged game state. Signal sources
must emit on Godot's main thread.

Mutable arrays, dictionaries and packed arrays are copied at capture time. Samples
cannot contain Objects, Callables, Signals, RIDs or cyclic containers. Native target
and signal references are weak. Script bindings follow normal GDScript ownership.

Status reports counts, limits, track metadata, timestamps, error details and an
explicit stop reason: requested, sample/duration/byte limit, oversized sample,
lost source, track/value error, or endpoint removal. Failed rows are omitted;
the preceding complete rows remain available. A blocked Godot main thread also blocks
the duration monitor.

## Capture cost

Capture preallocates native value columns and shared clock columns. Common scalar,
vector and transform samples build no row dictionaries or JSON. Retrieval builds
and encodes pages separately. Container snapshots, string size accounting, getters
and scripts can allocate. `status.bytes` is a conservative wire charge, not measured
RAM usage. Nothing samples or serializes per frame outside active capture.
