# Stagehand

Stagehand lets you inspect and control a running game from code. You can
explore a menu, take a screenshot, or hold a key until something happens
in the game. You're interacting with the same game the player sees.

A game can also expose its own API. For example, a card game might let you
read your hand and play a card by name. Check the [index](./) for a game
guide before you start working out where to click.

## Connect

The running game serves its own [JavaScript client](./client.mjs). Use the
full connection URL the game gave you. Keep any `#token=…` private.
If you already connected through a game guide, use its Stagehand client
(often `game.client`) and skip this step. Otherwise, save `client.mjs` in
your working directory and connect to the tools directly.

```js
const { connectStagehand } = await import('./client.mjs');
const client = await connectStagehand('http://localhost:27120');
```

Keep that connection open for the examples below.

## What's available?

A **service** is a group of things you can ask the game about or ask it
to do. For example, an inventory service might let you list items and
equip one. List the services in this game and the operations each offers:

```js
console.table(await client.listServices(), ['id', 'label', 'operations', 'conditions']);
```

If the list includes `Inventory`, take a closer look:

```js
const inventory = client.service('Inventory');
console.log(await inventory.describe());
```

If several services share a label, use `client.serviceById(id)` with the ID
from the table.

## Built-in modules

Stagehand includes these tools for Godot games. The game decides which
ones to enable. To see which features are enabled on your connection:

```js
console.log(client.session.features);
```

| Module | What it does |
| --- | --- |
| `scene` | Find objects by name or type in the game's scene tree. |
| `object` | Inspect objects, read or change properties, and call methods. |
| `screen` | Capture screenshots of the game or a particular viewport. |
| `input` | Click, send keystrokes, or trigger named game actions. |
| `conditions` | Wait for a condition or release input when it becomes true. |
| `recorder` | Sample values over time, such as a character's position each frame. |
| `runtime` | Inspect the engine, display and game clock. |
| `script` | Execute GDScript inside the running game. |

A module can be partially enabled. For example, `object.read` lets you
read a button's label without granting permission to change it or call
arbitrary methods.

## Find and click a button

The label **Play** might belong to a node named `StartButton`. With
`scene` and `object.read`, look up the names and labels in one call:

```js
const { nodes, more } = await client.scene.query({
  class: 'Button',
  include: ['text', 'visible_in_tree', 'disabled']
});
console.table(nodes, ['path', 'text', 'visible_in_tree', 'disabled']);
```

By default you get up to 100 matches. If `more` is true, repeat the query
with `offset` set to the number of rows you've seen, or narrow the search
with `root`.

Each row includes a live reference to the button. If the button you
want is in row 2, use `input` to click it:

```js
await nodes[2].node.click();
```

Once you know the name, you can skip the table. `one` expects exactly
one match. `find` returns the first match or `null`, and `all` returns
every match.

```js
const play = await client.scene.one({ name: 'StartButton' });
await play.click();
```

If another control covers the center of the button, Stagehand refuses
the click. To see what's in the way, capture the screen:

```js
const { image, width, height } = await client.screen.capture();
```

`image` contains PNG bytes from the last rendered frame. The dimensions
are in game pixels. A click can arrive before the screen updates.

## Use the controls

List the game's named actions:

```js
console.table((await client.input.actions()).actions);
```

If `ui_accept` is listed, you can activate it regardless of which key
the player has assigned:

```js
await client.input.tap({ action: 'ui_accept' });
```

To test a specific key instead, use `await client.input.tap({ key: 'Enter' })`.

## Wait without polling

Suppose the game lists a `Player` service with a `climbing` condition.
You can hold forward until the character grabs a ladder, then release
before the next movement step:

```js
const player = client.service('Player');
const result = await client.input.holdUntil({
  hold: [{ action: 'move_forward' }],
  until: player.condition('climbing'),
  maxSimulationSeconds: 5
});
```

Check `result.reason` for `'condition_matched'`. If the character was
already climbing, nothing was pressed. To wait without driving the
character, use `client.waitUntil` with the same options except `hold`.

## Things to keep in mind

- Look up objects again after a scene change. A new button with the same
  name isn't the old button.
- Input goes to the local game. Watching player two doesn't direct input
  to player two. Avoid competing with a human at the controls.
- Taps, timed holds and condition checks need unpaused physics. Wall-clock
  timeouts keep running during a pause. Click paused menu buttons directly.
- If a request times out, check the game before repeating it.
- `client.close()` disconnects without quitting the game.

For editor help, save the TypeScript declarations linked on the [index](./)
beside `client.mjs`. Import only the JavaScript file.
