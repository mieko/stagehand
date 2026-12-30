# Greeter Demo API

Download the [JavaScript client](./client.mjs). From Node.js 22 or newer, connect
with the game's connection URL and call the `Fixture` service to echo a value.

```js
const { connect } = await import('./client.mjs');
const game = await connect(address);
const fixture = game.service('Fixture');
console.log(await fixture.invoke('echo', { value: 'Hello!' }));
game.close();
```

See the [Stagehand API](./api.md) to explore the available tools.
