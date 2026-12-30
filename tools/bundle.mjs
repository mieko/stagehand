import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const stock = fileURLToPath(new URL('../addons/stagehand/', import.meta.url));

// TypeScript resolves ./stagehand.mjs to the declaration beside the game types.
// Only the bundled JS runs. Keep the game's own imports and re-exports intact.
async function bundleTypes(input, output, addon) {
  const core = join(dirname(output), 'stagehand.d.mts');
  if (output === core) throw new Error('Reserve stagehand.d.mts for the core types');

  const game = await readFile(input, 'utf8');
  await copyFile(join(addon, 'client.d.mts'), core);
  await writeFile(output, game.replace(/\bfrom\s+(['"])godot-stagehand\1/g, "from './stagehand.mjs'"));
}

export async function buildClient({ entry, output, addon = stock }) {
  const input = resolve(entry);
  const outfile = resolve(output);
  const client = resolve(addon, 'client.mjs');
  const types = input.replace(/\.mjs$/, '.d.mts');
  const typed = types !== input && existsSync(types);
  if (typed && !outfile.endsWith('.mjs')) throw new Error('Typed client output must end in .mjs');

  const cwd = input.startsWith(process.cwd() + sep) ? process.cwd() : dirname(input);
  await bundleJs(input, outfile, client, cwd);

  // esbuild labels the alias with its real path, including any private staging directory.
  // Replace only that source label, keeping the game's own module boundaries readable.
  const label = relative(realpathSync(cwd), realpathSync(client)).split(sep).join('/');
  const source = await readFile(outfile, 'utf8');
  const lines = source.split('\n');
  const index = lines.indexOf('// ' + label);
  if (index >= 0) {
    lines[index] = '// godot-stagehand/client.mjs';
    await writeFile(outfile, lines.join('\n'));
  }

  if (typed) await bundleTypes(types, outfile.slice(0, -4) + '.d.mts', addon);
}

async function bundleJs(input, outfile, client, cwd) {
  // Resolve from the game, even when this tool comes from a separate checkout.
  const require = createRequire(input);
  let esbuild;
  try {
    esbuild = require.resolve('esbuild');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
  }

  if (esbuild) {
    await require(esbuild).build({
      absWorkingDir: cwd,
      entryPoints: [input],
      alias: { 'godot-stagehand': client },
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      outfile,
    });
    return;
  }

  try {
    await promisify(execFile)('esbuild', [
      input,
      '--alias:godot-stagehand=' + client,
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--target=node22',
      '--outfile=' + outfile,
    ], { cwd });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error('No esbuild found. In your game directory run: npm install --save-dev esbuild');
  }
}

const script = process.argv[1];
if (script && existsSync(script) && realpathSync(script) === import.meta.filename) {
  const [entry, output] = process.argv.slice(2);
  if (process.argv.length !== 4)
    throw new Error('Usage: node tools/bundle.mjs <game.mjs> <output.mjs>');
  await buildClient({ entry, output });
}
