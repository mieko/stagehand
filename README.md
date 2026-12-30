# Stagehand

Stagehand is a pure GDScript addon for inspecting and controlling a running
Godot game. Think browser DevTools, but for your game. Explore the scene
tree, click a button, take a screenshot or [record a character's position](docs/recording.md)
frame by frame.

You can also give a bot or an agent a way to play without giving it a
debugger. In a card game, for example, you might let it read its hand
and play a card by name.

Already have a connection URL? Start with the [Stagehand guide](addons/stagehand/api.md).

## Try it in your game

1. Copy [addons/stagehand](addons/stagehand) into your project's `addons` directory.
2. Add `res://addons/stagehand/debug.gd` as an autoload.
3. Run a debug build and look for `STAGEHAND_READY` in the Godot console.

No build step or editor plugin. The autoload stays inactive in release builds.
In debug builds, **any local process can run GDScript inside your game**.

The console prints one URL. Open it in a browser for the docs and matching
JavaScript client, or hand it to an agent and ask it to try your game.

To try it yourself, run `node` from your project directory. You already have
the client in the addon. Use the URL Godot printed:

```js
const { connect } = await import('./addons/stagehand/client.mjs');
const game = await connect('http://localhost:49152');
```

Suppose you're looking at a menu. Which buttons are disabled?

```js
const { nodes } = await game.scene.query({
  class: 'Button',
  include: ['text', 'disabled'],
});
console.table(nodes, ['path', 'text', 'disabled']);
```

Each row includes a live reference to the button. If Play is on row 2:

```js
await nodes[2].node.click();
```

The click goes through Godot's input system. If a dialog covers the button,
Stagehand refuses to click through it.

Call `game.close()` to disconnect without quitting the game.

## Give players an API

Suppose your inventory node already has a method called
`try_equip(slot: int, item: String) -> bool`. Here's how to offer it
to a script as `equip`.

Instead of the debug autoload, add a Stagehand bridge to the inventory
node. By default the bridge exposes none of the debugging tools.

```gdscript
const Stagehand = preload("res://addons/stagehand/bridge.gd")

func _ready() -> void:
    var bridge := Stagehand.new()
    add_child(bridge)
    bridge.expose("Inventory", self, {
        "operations": { "equip": try_equip },
    })

    if bridge.serve_client() == OK and bridge.start_local() == OK:
        print("http://localhost:", bridge.get_port())
```

Connect to the new address. The client discovers the method and its
arguments directly from your game:

```js
const client = await connect(address);
const inventory = client.service('Inventory');
const equipped = await inventory.equip(2, 'sword');
```

Your game still decides whether the player owns that sword and can equip
it. The client gets the answer back.

`start_local()` accepts connections from this computer without a password.
For remote access or shared machines, see
[protected connections](addons/stagehand/README.md#remote-connections).

## Where to go next

- [Hosting](addons/stagehand/README.md) — expose game methods, select tools and configure exports.
- [JavaScript](client/README.md) — watch a game, wait for events and use TypeScript.
- [Modding](addons/stagehand/README.md#bundle-a-game-specific-client) — bundle a custom
  client or [omit tools from the build](docs/development.md#restricted-builds).
- [Other languages](docs/protocol.md) — Stagehand speaks JSON-RPC over WebSocket.

[Development and testing](docs/development.md) · [Security](docs/security.md) · [MIT license](LICENSE)
