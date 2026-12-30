import {
  type Binding,
  connect,
  defineGame,
  RemoteService,
  Spectator,
} from '../../addons/stagehand/client.mjs';

const game = await connect('http://localhost:12345', {
  services: {
    roster: {
      contract: 'Roster',
      label: 'close',
      version: '1',
      requires: ['lookup'],
      bind: (remote, descriptor) => ({
        lookup: () => remote.invoke('lookup'),
        reset: descriptor.operations.includes('reset') ? () => remote.invoke('reset') : undefined,
      }),
    },
  },
});
await game.services.roster?.lookup();
await game.services.roster?.reset?.();
// @ts-expect-error The local binding did not declare teleport.
await game.services.roster?.teleport();
if (game.scene) await (await game.scene.one({ class: 'Button' })).click?.();
if (game.input) {
  const { actions } = await game.input.actions();
  await game.input.tap({ action: actions[0].name });
  await game.input.tap({ key: 'Space' });
  // @ts-expect-error A mouse button is not a keyboard key.
  await game.input.press({ button: 'Space' });
  // @ts-expect-error An action and a key are two distinct inputs.
  await game.input.tap({ key: 'Space', action: 'jump' });
  const step = await game.input.sequence({
    ticks: 2,
    events: [{ atTick: 0, input: { action: 'move_forward' }, pressed: true }],
    maxWallMs: 500,
  });
  step.input.syntheticPosition.args;
  const actor = game.service('Player');
  if (actor && game.input.holdUntil) {
    const result = await game.input.holdUntil({
      hold: [{ action: 'move_forward' }],
      until: actor.condition('climbing'),
      maxSimulationSeconds: 5,
    });
    result.appliedTicks.toFixed();
  }
}
if (game.scene && game.recorder) {
  const object = await game.scene.one({ name: 'Player' });
  await game.recorder.record({
    tracks: [{ object, property: 'global_position' }],
    everyN: 2,
    maxSamples: 30,
    maxSeconds: 5,
  });
  const { samples, nextOffset } = await game.recorder.read();
  samples[0].elapsedUsec.toFixed();
  await game.recorder.read({ offset: nextOffset });
}
game.close();

const open = defineGame({
  services: { match: { contract: 'Match', version: '1' } },
});
const session = await open('http://localhost:12345');
await session.services.match?.invoke('start');
const red = session.service('RedTeam');
if (red instanceof Spectator) await red.spectateOnce({ timeoutMs: 10 });
for await (const frame of session.spectate()) {
  console.log(frame.view);
  break;
}
const page = await session.scene?.query({ class: 'Button', include: ['text', 'visibleInTree'] });
if (page?.nodes[0].visibleInTree) console.log(page.nodes[0].text, page.nodes[0].path);
// @ts-expect-error no default address
await open();
const play = defineGame({
  address: 'http://localhost:12345',
  services: {
    player: {
      version: '1',
      bind: (remote: RemoteService) => ({
        client: remote.client,
        list: () => remote.invoke('list'),
      }),
    },
  },
  root: 'player',
  setup(player) {
    return player.list();
  },
});
const player = await play();
await player.list();
player.client.close();
// @ts-expect-error root is the player, not a session
await player.service('Player');

const roster: Binding<{ reset(): Promise<void> }> = {
  version: '1',
  bind: (remote) => ({
    reset: async () => {
      await remote.invoke('reset');
    },
  }),
};
const bound = await connect('http://localhost:12345', { services: { roster } });
await bound.services.roster?.reset();
// @ts-expect-error a custom wrapper exposes only its own methods
await bound.services.roster?.invoke('reset');
bound.close();

const extras = await open('http://localhost:12345', {
  services: {
    other: roster,
    match: roster,
  },
});
await extras.services.other?.reset();
await extras.services.match?.invoke('start');
// @ts-expect-error the game's automatic binding wins over the supplied wrapper
await extras.services.match?.reset();
extras.close();
