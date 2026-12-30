// Generate local bindings from service metadata. The client always comes from disk.
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { connect, isSpectator, serviceMethods } from '../addons/stagehand/client.mjs';

const types = {
  bool: 'boolean',
  float: 'number',
  int: 'number | bigint',
  string: 'string',
  dictionary: 'Record<string, unknown> | Map<unknown, unknown>',
  variant: 'unknown',
  void: 'null',
};

function typeName(kind) {
  return typeof kind === 'string' ? types[kind] : 'Array<' + types[kind.array] + '>';
}

const reserved = new Set(
  (
    'arguments eval await break case catch class const continue debugger default delete do else enum ' +
    'export extends false finally for function if implements import in instanceof interface let new ' +
    'null package private protected public return static super switch this throw true try typeof var void while with yield'
  ).split(' '),
);

function parameters(args) {
  return args
    .map(({ name, type, optional }, i) => {
      // Use ordinary parameter names when possible. The fallback uses a disjoint alphabet.
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) || reserved.has(name)) {
        name = '$arg' + i;
      }
      return name + (optional ? '?' : '') + ': ' + typeName(type);
    })
    .join(', ');
}

export function generateBindings(descriptors) {
  const roots = new Map();
  for (const descriptor of descriptors) {
    if (!descriptor.tool)
      roots.set(descriptor.label, roots.has(descriptor.label) ? null : descriptor);
  }
  const specs = [];
  const declarations = [
    "import type {MethodBinding, RemoteService, Spectator} from './client.mjs';",
  ];
  const aliases = [];
  for (const label of [...roots.keys()].sort()) {
    const root = roots.get(label);
    if (!root) continue;
    // Preserve both labels if lowercasing would hide an existing service.
    const lower = label.replace(/^[A-Z]/, (c) => c.toLowerCase());
    const alias = roots.has(lower) ? label : lower;
    const signatures = serviceMethods(root);
    const base = isSpectator(root) ? 'Spectator' : 'RemoteService';
    // Export the public name without shadowing globals such as Promise or Map.
    const name = '$Service' + specs.length;
    declarations.push('interface ' + name + ' extends ' + base + ' {');
    for (const [op, sig] of Object.entries(signatures)) {
      if (sig === undefined) throw new Error('Invalid signature on ' + label + '.' + op);
      const args = sig ? parameters(sig.parameters) : 'params?: Record<string, unknown>';
      const result = sig ? typeName(sig.returns) : 'unknown';
      declarations.push('  ' + JSON.stringify(op) + '(' + args + '): Promise<' + result + '>;');
    }
    declarations.push('}');
    if (/^[A-Z][A-Za-z0-9_]*$/.test(label))
      declarations.push('export type { ' + name + ' as ' + label + ' };');
    aliases.push('  readonly ' + JSON.stringify(alias) + ': MethodBinding<' + name + '>;');
    specs.push([
      alias,
      {
        label,
        contract: root.contract,
        version: root.version,
        requires: Object.keys(signatures),
        signatures,
      },
    ]);
  }
  declarations.push('export declare const services: {', ...aliases, '};', '');
  return {
    js: 'export const services = Object.fromEntries(' + JSON.stringify(specs, null, 2) + ');\n',
    types: declarations.join('\n'),
  };
}

async function main() {
  const {
    values: { out, addon },
  } = parseArgs({
    options: {
      out: { type: 'string' },
      addon: {
        type: 'string',
        default: fileURLToPath(new URL('../addons/stagehand/', import.meta.url)),
      },
    },
  });
  if (!out || process.stdin.isTTY)
    throw new Error('Supply a connection URL on stdin and --out <new directory>');
  let address = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) address += chunk;
  const game = await connect(address.trim());
  try {
    const { js, types } = generateBindings(await game.listServices());
    await mkdir(out);
    for (const file of ['client.mjs', 'client.d.mts'])
      await copyFile(join(addon, file), join(out, file));
    await writeFile(join(out, 'bindings.mjs'), js);
    await writeFile(join(out, 'bindings.d.mts'), types);
  } finally {
    game.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
