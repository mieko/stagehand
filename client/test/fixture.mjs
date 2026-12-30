import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, cp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const godot = process.env.STAGEHAND_GODOT ?? 'godot';

export function bundlerEnv() {
  // npm's esbuild launcher may use /usr/bin/env node.
  const dirs = [dirname(process.env.STAGEHAND_ESBUILD), dirname(process.execPath)];
  return { ...process.env, PATH: dirs.join(delimiter) };
}

export async function launchFixture({
  enabled, fixture = 'fixture', bindAddress, bundleClient = false, expectedErrors = [],
  strictDeclarations, features,
  token = randomBytes(24).toString('hex'),
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'stagehand-test-'));
  let child,
    output = '';
  const unexpectedErrors = () => output.split('\n').filter(line =>
    /SCRIPT ERROR:|ERROR:/.test(line) && !expectedErrors.some(pattern => pattern.test(line)));
  const userDirectory = join(
    homedir(),
    'Library/Application Support/stagehand-tests',
    basename(directory),
  );
  const stop = async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    if (process.env.STAGEHAND_KEEP_FIXTURE) console.log(`Fixture: ${directory}\n${output}`);
    else {
      await rm(directory, { recursive: true, force: true });
      if (process.platform === 'darwin') await rm(userDirectory, { recursive: true, force: true });
    }

    assert.deepEqual(unexpectedErrors(), [], `fixture emitted an unexpected engine error:\n${output}`);
  };

  try {
    await cp(join(repo, 'tests', fixture), directory, { recursive: true });
    const addon = join(directory, fixture === 'debug' ? 'nested/provider' : '', 'addons/stagehand');
    if (features) {
      const { buildStagehand } = await import('../../tools/restrict.mjs');
      await mkdir(join(directory, 'addons'));
      await buildStagehand({output: addon, features});
    } else {
      await cp(join(repo, 'addons/stagehand'), addon, { recursive: true });
    }

    await cp(join(repo, 'tests/fixture/export_presets.cfg'), join(directory, 'export_presets.cfg'));

    if (bundleClient) {
      const build = spawnSync(process.execPath, [
        join(repo, 'tools/bundle.mjs'), 'game-client.mjs', 'served/client.mjs',
      ], {
        cwd: directory,
        encoding: 'utf8',
        env: bundlerEnv(),
      });
      assert.ifError(build.error);
      assert.equal(build.status, 0, build.stderr);
      await writeFile(join(directory, 'served/api.md'), '# Packaged Stagehand API\n');
    }

    const project = join(directory, 'project.godot');
    await writeFile(
      project,
      (await readFile(project, 'utf8')).replace(
        'config/custom_user_dir_name="stagehand-fixture"',
        `config/custom_user_dir_name="stagehand-tests/${basename(directory)}"`,
      ) + (strictDeclarations ? '\n[debug]\ngdscript/warnings/untyped_declaration=2\n'
        + 'gdscript/warnings/static_called_on_instance=2\n' : ''),
    );

    let binary = godot;
    let args = ['--headless', '--audio-driver', 'Dummy', '--path', directory];
    if (process.env.STAGEHAND_RELEASE) {
      const runtime = join(directory, 'release');
      await mkdir(runtime);
      const pack = join(runtime, 'fixture.pck');
      const exported = spawnSync(
        godot,
        ['--headless', '--path', directory, '--export-pack', 'Stagehand Fixture', pack],
        {
          encoding: 'utf8',
          timeout: 30_000,
        },
      );

      assert.equal(exported.status, 0, `Export failed:\n${exported.stdout}\n${exported.stderr}`);
      binary = join(runtime, 'fixture');
      await cp(process.env.STAGEHAND_RELEASE, binary);
      args = ['--headless', '--audio-driver', 'Dummy'];
    }
    if (process.env.STAGEHAND_GRAPHICAL === '1') args = args.filter((arg) => arg !== '--headless');
    child = spawn(binary, args, {
      env: {
        ...process.env,
        STAGEHAND_TOKEN: token,
        STAGEHAND_BIND_ADDRESS: bindAddress ?? '',
        ...(enabled ? { STAGEHAND_FEATURES: enabled.join(',') } : {}),
        ...(enabled === null ? { STAGEHAND_SKIP_FEATURES: '1' } : {}),
      },
    });

    const addresses = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Fixture did not start:\n${output}`)),
        15_000,
      );
      const collect = (chunk) => {
        output += chunk.toString();

        const match = output.match(/STAGEHAND_READY (?:http:\/\/localhost:)?(\d+)/);
        if (!match && /SCRIPT ERROR:|ERROR:/.test(output)) {
          clearTimeout(timer);
          reject(new Error(`Fixture failed to load:\n${output}`));

          return;
        }
        if (match) {
          clearTimeout(timer);
          let host = bindAddress ?? '127.0.0.1';
          if (host === '*' || host === '0.0.0.0') {
            host = '127.0.0.1';
          } else if (host === '::') {
            host = '::1';
          }

          const authority = `${host.includes(':') ? `[${host}]` : host}:${match[1]}`;
          resolve({ url: `http://${authority}`, rpcUrl: `ws://${authority}/rpc` });
        }
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Fixture exited ${code}:\n${output}`));
      });
    });

    const waitForOutput = (pattern, timeoutMs = 2000) => new Promise((resolve, reject) => {
      const check = () => {
        if (unexpectedErrors().length) finish(new Error(`Fixture engine error:\n${output}`));
        else if (pattern.test(output)) finish();
      };
      const finish = (error) => {
        clearTimeout(timer);
        child.stdout.off('data', check);
        child.stderr.off('data', check);
        if (error) reject(error);
        else resolve(output);
      };
      const timer = setTimeout(
        () => finish(new Error(`Missing fixture output: ${pattern}\n${output}`)), timeoutMs,
      );

      child.stdout.on('data', check);
      child.stderr.on('data', check);
      check();
    });

    const connectionUrl = token
      ? addresses.url + '/#token=' + encodeURIComponent(token)
      : addresses.url;
    return { ...addresses, connectionUrl, token, stop, output: () => output, waitForOutput };
  } catch (error) {
    await stop().catch(() => {});

    throw error;
  }
}
