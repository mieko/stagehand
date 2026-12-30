# Hosting Stagehand in Godot

For local debugging, [add the debug autoload](../../README.md#try-it-in-your-game).
For players and mods, start with a bridge and publish only what you want
the game to offer.

A **bridge** is the node that accepts connections. A **service** is a named
part of your game's API, such as an inventory or a scoreboard. One bridge
can host many services. Put it on a long-lived node if clients should stay
connected across scene changes. A service can come and go with its owner.

## Start a bridge

This example serves the stock client and docs on a local port. Add the
addon to your project first. If you put it somewhere other than
`addons/stagehand`, adjust the preload path.

```gdscript
extends Node

const Stagehand = preload("res://addons/stagehand/bridge.gd")
var bridge := Stagehand.new()


func _ready() -> void:
	add_child(bridge)
	# Enable tools and publish your initial services here.

	var error := bridge.serve_client()
	if error == OK:
		error = bridge.start_local()
	if error != OK:
		push_error(error_string(error))
		return

	print("http://localhost:", bridge.get_port())
```

Anyone on this computer can connect. See [remote connections](#remote-connections)
for authentication. The address works in a browser for discovery and in the
[JavaScript client](../../client/README.md) for control.

## Choose the listener's features

Skip `enable` for a game API with no built-in tools. For a mod that also
needs to navigate menus, call it once before starting the bridge:

```gdscript
var setup := bridge.enable(["scene", "object.read", "input"])
if setup != OK:
	push_error(error_string(setup))
	return
```

This selection applies to every connection. It grants more than menu access:
for example, `object.read` can read hidden state. See the [feature table](../../docs/security.md)
before choosing. To omit the code itself, make a
[restricted build](../../docs/development.md#restricted-builds).

`bridge.configuration()` reports `available` (included in the build),
`selected` (enabled here) and `configured` (whether you've made a selection).
An invalid selection returns `ERR_INVALID_PARAMETER`. A second selection
returns `ERR_ALREADY_IN_USE`, even after stopping and restarting the listener.

## Publish a service

Suppose your game already has an inventory node with two methods,
`try_equip(slot: int, item: String) -> bool` and
`drop_item(slot: int, count: int = 1) -> void`. Register them directly:

```gdscript
func publish_inventory(inventory) -> void:
	bridge.expose("Inventory", inventory, {
		"operations": {
			"equip": inventory.try_equip,
			"drop": inventory.drop_item,
		},
	})
```

The client calls `inventory.equip(2, 'sword')` or `inventory.drop(2)`.
Godot supplies the default count. You can change the GDScript method name
without changing the public name. Keep parameter names stable: clients
send arguments by name.

Stagehand reads the signature once at registration. Parameters can be
`bool`, `int`, `float`, `String`, `Dictionary`, `Variant` or arrays of those
types. A single `payload: Dictionary` is still one named parameter.
For other shapes, use a handler. If registration fails, `expose` reports
the error and returns `null`.

### Know who's asking

In an ordinary method, `bridge.request_peer()` identifies the connection
during the call. For a whole request dictionary and an explicit caller,
use `Stagehand.handler`. This also works for lambdas, bound callables and
other languages where Stagehand can't read a GDScript signature.

```gdscript
var match_api: Stagehand.Service

func publish_match() -> void:
	match_api = bridge.expose("Table", self, {
		"contract": "Match",
		"version": "1",
		"operations": { "play": Stagehand.handler(play) },
		"observe": snapshot,
		"events": ["changed"],
		"conditions": { "ready": ready_to_play },
	})

func play(params: Dictionary, caller: Object) -> Variant:
	if not may_play(caller, params):
		return bridge.fail(-32602, "Illegal move")
	var receipt = play_card(params.card)
	match_api.publish("changed", snapshot())
	return receipt
```

A handler takes `(params, caller)`. Stagehand supplies the caller; the
game decides what that caller may do. An optional [signature](../../docs/protocol.md#registered-methods)
validates and converts the fields before the call. Omitted keys stay absent.

Capture the caller before deferring work. When applying it, check both
`bridge.is_peer_active(caller)` and the game's current permissions.
A connection can start closing before `bridge.connection_closed` fires.
Use that signal to release any controls the caller owns.
See [finishing an action](../../docs/protocol.md#asynchronous-operations).

### Names and lifetimes

In the example, clients look up `Table`. The `contract` field identifies the
API it implements (`Match`), so several tables can share one client binding.
It defaults to the label. The version defaults to `"1"`.

Each registration has a distinct ID. Return a `Stagehand.Service` from an
operation to give the caller another API, or return a Node to give it an
object reference. `"listed": false` hides a service from discovery, not
from callers who already know its ID.

Services owned by a Node retire when it leaves the tree. Keep other owners
alive yourself. Call `retire()` when a service ends or its signature
changes, even if the underlying object survives.

## Let clients wait for a condition

For a persistent state such as a player's turn, provide a zero-argument
`observe` callback and publish `changed` when the answer can change.
This supports [client waits](../../client/README.md#waiting-for-a-result)
without enabling any tools. A Godot signal with the same name doesn't
publish a service event.

For a check that must happen on a physics tick, enable `conditions`.
The `ready` condition in the Table example belongs to that service.
For a check that lives as long as the bridge, include it in your one
call to `enable`:

```gdscript
var error := bridge.enable(["conditions"], { "readyToPlay": ready_to_play })
```

The client uses the public name `readyToPlay`. The callback keeps its
GDScript name and returns a boolean or `{ "matched": bool, "value": data }`.
See [condition timing](../../docs/protocol.md#conditions).

## Let someone watch

The stock client knows how to [watch a Spectator service](../../client/README.md#spectating).
Expose just the information a spectator should see. Publish a change even
when a human made the move.

```gdscript
var spectator: Stagehand.Service


func publish_scoreboard() -> void:
	spectator = bridge.expose("Spectator", self, {
		"version": "2",
		"observe": _scoreboard,
		"events": ["changed"],
	})


func _scoreboard() -> Dictionary:
	return { "score": score, "round": current_round }


func _on_scoreboard_changed() -> void:
	spectator.publish("changed", null)
```

Set `"version": "2"` explicitly. The default for ordinary services is `"1"`.
Return `null` while there's no view to show. For several viewpoints use
distinct labels and set `"contract": "Spectator"` on each. Offering a
spectator view doesn't revoke other permissions on that connection.

## Serve the matching client and API reference

The addon includes a standalone JavaScript client and the Stagehand guide.
Call `serve_client()` before starting the listener to publish them. Supply a
game reference if you have one:

```gdscript
bridge.app_name = "My Game"
var error := bridge.serve_client("res://docs/game.md")
```

Check the return value before advertising the downloads. RPC can start without
publishing assets. In an export preset, include
`addons/stagehand/client.mjs,addons/stagehand/api.md` in the non-resource file
filter and add the path to your game reference if supplied.

Include `addons/stagehand/client.d.mts` in the filter for editor support beside
the stock client. For a custom client, see [ship game types](#ship-game-types).

The index at `/` links to the published client, types and API documents. These
downloads are public to clients that can reach the listener.
Pass the same HTTP base address to `connect()` for RPC at `/rpc`. Set
`app_name` before `start()` to name the game on the index.

### Bundle a game-specific client

If the stock client fits, skip this step. Bundling changes the JavaScript API;
it doesn't grant or restrict access to the game. For a custom
[game connector](../../client/README.md#a-game-client),
keep the Stagehand checkout in `stagehand/`. Import from `godot-stagehand` in
your game module. From your game directory, install esbuild once if needed and
build the downloadable client whenever its sources change.

```sh
npm install --save-dev esbuild
node stagehand/tools/bundle.mjs client/game.mjs dist/client.mjs
```

The optional tool resolves esbuild from the entry's project or uses an esbuild
executable on PATH. It bundles the client from this Stagehand checkout into
one Node 22 ESM file. Existing build scripts can call it directly.

```js
import { buildClient } from './stagehand/tools/bundle.mjs';

await buildClient({ entry: 'client/game.mjs', output: 'dist/client.mjs' });
```

### Ship game types

If `client/game.d.mts` exists beside `client/game.mjs`, the same command
writes `dist/client.d.mts` for the game and `dist/stagehand.d.mts` for the selected
addon. Save both beside `client.mjs` for editor support. Only the JS file runs.
Re-export Stagehand in both the JavaScript entry and its declarations. Your game
can define its own `connect` while `connectStagehand` still opens the tools client.

```ts
import type { StagehandClient } from 'godot-stagehand';
export * from 'godot-stagehand';

export interface Game {
  client: StagehandClient;
  score(): Promise<number>;
}
export function connect(address: string): Promise<Game>;
```

The helper rewrites the declaration imports and re-exports to `./stagehand.mjs`.
TypeScript resolves this to `stagehand.d.mts`. There is no second runtime module.
For a restricted distribution, pass the output directory of `buildStagehand` as
`addon` to `buildClient`. Check the three files with `tsc` outside your source tree.

Include all three files in your export and publish both type links on the index.

```gdscript
var error := bridge.serve_client(
    "res://docs/game.md",
    "res://dist/client.mjs",
    "",
    "res://dist/client.d.mts",
    "res://dist/stagehand.d.mts",
)
```

Custom clients can supply only their own declaration file or omit both type paths.
You can serve a self-contained module produced another way. Only the build machine needs esbuild.

## Remote connections

`start_local()` uses the available loopback interfaces on one port without
a token. For a shared machine, use `bridge.start(token)`. This requires a
nonempty token and defaults to `127.0.0.1`.

To accept remote connections, pass a specific interface address or `"*"`
for all interfaces:

```gdscript
var error := bridge.start(token, 49152, "*")
```

Use `"0.0.0.0"` for IPv4 only, `"::"` for IPv6 only, or `"localhost"` for
both available loopback families. With port `0`, read the chosen port with
`bridge.get_port()` after startup succeeds.

Give the client the reachable address with `"/#token=" + token.uri_encode()`
appended to the origin. Keep that URL private. The docs and client files
remain public to anyone who can reach the server.

Stagehand serves plain HTTP and WebSocket. See
[protecting the connection](../../docs/security.md#protect-the-connection)
for tunnels, proxies and untrusted networks.
