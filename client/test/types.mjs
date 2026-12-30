// Run separately from the runtime tests. TypeScript is an optional development tool.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateBindings } from '../../tools/types.mjs';
import { buildStagehand } from '../../tools/restrict.mjs';

const root = await mkdtemp(join(tmpdir(), 'stagehand-types-'));
try {
  await buildStagehand({ output: join(root, 'services'), features: [] });
  await buildStagehand({
    output: join(root, 'play'),
    features: ['scene', 'input', 'object.read', 'conditions', 'record.properties'],
  });
  await buildStagehand({ output: join(root, 'structure'), features: ['scene'] });
  const { types } = generateBindings([
    {
      label: 'Inventory',
      contract: 'Inventory',
      version: '1',
      operations: ['drop', 'trade', 'then', 'get"it'],
      operation_info: {
        drop: {
          signature: {
            parameters: [
              { name: 'slot', type: 'int' },
              { name: 'count', type: 'int', optional: true },
            ],
            returns: 'void',
          },
        },
        'get"it': {
          signature: {
            parameters: [
              { name: 'default', type: { array: 'string' } },
              { name: ');boom(', type: 'bool' },
            ],
            returns: 'int',
          },
        },
      },
    },
    ...['RedTeam', 'Promise', 'Map', 'map'].map((label) => ({
      label,
      contract: label === 'RedTeam' ? 'Spectator' : label,
      version: label === 'RedTeam' ? '2' : '1',
      operations: [],
      operation_info: {},
    })),
  ]);
  await writeFile(join(root, 'services', 'bindings.d.mts'), types);
  const example = join(root, 'example.mts');
  await writeFile(
    example,
    `
import {connect as open} from './services/client.mjs';
import {connect} from './play/client.mjs';
import {connectStagehand as inspect} from './structure/client.mjs';
const structure = await inspect('http://localhost:49153');
await structure.scene?.query({ class: 'Button' });
// @ts-expect-error A scene-only distribution cannot read properties.
await structure.scene?.query({ include: ['text'] });

import {services, type Inventory} from './services/bindings.mjs';
const table = await open('http://localhost:49152',{services});
const inv: Inventory | undefined = table.services.inventory;
await table.services.redTeam?.spectateOnce();
await table.services.promise?.describe();
await table.services.Map?.describe();
await table.services.map?.describe();
if(inv){
 const result:null=await inv.drop(3n);
 await inv.drop(2,1);
 await inv.trade({offer:'map'});
 const id:number|bigint=await inv['get"it'](['a'],false);
 // @ts-expect-error signed item counts are numbers or bigint.
 await inv.drop(1,'two');
 // @ts-expect-error the thenable hook stays reserved.
 await inv.then();
}
// @ts-expect-error unchecked labels give generic services.
await table.service('Inventory')?.drop(2);
const match = table.service('Match')!;
await match.waitFor(state => Boolean(state));
const play = await match.start<{score:number}>('play');
play.id.toUpperCase();
(await play.finished).score.toFixed();
// @ts-expect-error A service action does not imply remote cancellation.
await play.cancel();
(await match.perform<{score:number}>('play')).score.toFixed();
// @ts-expect-error This game ships no input tool.
await table.input?.tap({action:'jump'});
// @ts-expect-error There is no physics condition runner either.
await table.waitUntil({until:{name:'ready'}, maxSimulationSeconds:1});

const game = await connect('http://localhost:49153');
if (game.scene) {
  const button = await game.scene.one({class:'Button'});
  await button.click?.();
  await button.get?.('text');
  await game.recorder?.inspect({object: button, property:'visible'});
  // @ts-expect-error This distribution cannot invoke arbitrary methods.
  await button.call?.('hide');
  // @ts-expect-error A recorder cannot add method access.
  await game.recorder?.inspect({object: button, method:'hide'});
}
await game.input?.tap({action:'ui_accept'});
await game.waitUntil({until:{name:'ready'}, maxSimulationSeconds:1});
// @ts-expect-error Scripted conditions are unavailable.
await game.waitUntil({source:'', maxSimulationSeconds:1});
// @ts-expect-error No script tool.
await game.script?.evaluate({source:''});
`,
  );
  execFileSync(
    'tsc',
    [
      '--noEmit',
      '--strict',
      '--target',
      'esnext',
      '--module',
      'esnext',
      '--moduleResolution',
      'node',
      'client/test/services.mts',
      example,
    ],
    { stdio: 'inherit' },
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
