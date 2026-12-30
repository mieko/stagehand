// Produce a self-contained addon in a fresh directory. Only the catalog is generated.
import { cp, mkdir, writeFile, appendFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const addon = fileURLToPath(new URL('../addons/stagehand/', import.meta.url));
const core = [
  'bridge',
  'features',
  'failure',
  'operation',
  'http',
  'listener',
  'native_signals',
  'values',
  'websocket',
];
const modules = {
  runtime: ['runtime'],
  scene: ['scene_tree'],
  'object.read': ['object_reader'],
  screen: ['screen'],
  input: ['input', 'input_device', 'input_plan'],
  conditions: ['conditions', 'predicates'],
  'record.properties': [
    'property_recorder',
    'property_reader',
    'property_recording_buffer',
    'object_reader',
  ],
};

export async function buildStagehand({ output, features }) {
  for (const name of features) {
    if (!Object.hasOwn(modules, name)) throw new Error('Unknown restricted feature: ' + name);
  }

  const names = Object.keys(modules).filter((name) => features.includes(name));
  const scripts = new Set([...core, ...names.flatMap((name) => modules[name])]);
  const catalog = [
    'extends RefCounted',
    '',
    names.includes('conditions')
      ? 'const PREDICATES = preload("predicates.gd")'
      : 'const PREDICATES = null',
    'const METHODS = null',
    'const ACCESS = null',
    'const FEATURES := {',
    ...names.map((name) => `\t"${name}": preload("${modules[name][0]}.gd"),`),
    '}',
    '',
    '',
    'static func configure(bridge: Node) -> void:',
    '\tbridge.native_codec = JSON.new()',
    '\tbridge.signal_factory = preload("native_signals.gd")',
    '',
  ];

  // Refuse existing directories. A previous full build may have left executable files.
  await mkdir(output);
  await cp(new URL('../LICENSE', import.meta.url), join(output, 'LICENSE'));
  for (const script of scripts) {
    for (const ext of ['gd', 'gd.uid'])
      await cp(join(addon, script + '.' + ext), join(output, script + '.' + ext));
  }
  for (const file of ['catalog.gd.uid', 'client.mjs', 'client.d.mts', 'api.md'])
    await cp(join(addon, file), join(output, file));

  const selection = names.map((name) => JSON.stringify(name)).join(' | ') || 'never';
  await appendFile(
    join(output, 'client.d.mts'),
    '\ninterface Distribution { features: ' + selection + ' }\n',
  );
  await writeFile(join(output, 'catalog.gd'), catalog.join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: { output: { type: 'string' }, features: { type: 'string' } },
  });
  if (!values.output || values.features === undefined)
    throw new Error(
      'Usage: node tools/restrict.mjs --output <new directory> --features scene,object.read,input',
    );

  await buildStagehand({
    output: resolve(values.output),
    features: values.features ? values.features.split(',') : [],
  });
}
