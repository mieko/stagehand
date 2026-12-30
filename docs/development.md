# Development and compatibility

To use Stagehand in your game, follow the [quick start](../README.md#try-it-in-your-game).
This guide covers testing Stagehand itself, [building a restricted addon](#restricted-builds)
and [engine compatibility](#compatibility-and-limits).

## Run the checks

The integration tests use Node.js 22+ and a temporary Godot project with its
own port and token. They don't launch your game. Tests run headless by default.

Choose the Godot executable explicitly if `godot` is not on PATH:

```sh
STAGEHAND_GODOT=/path/to/Godot npm test
```

The transport tests also connect using the downloaded client. Set
`STAGEHAND_ESBUILD=/path/to/esbuild` to exercise the optional bundler CLI.

With TypeScript installed, run `npm run test:types` to check handwritten and
generated declarations against the full, restricted and service-only clients.
This check is independent of the Node test runner.

Headless runs skip the rendered-pixel assertion. To check an exported release,
supply an editor and matching release-template executable:

```sh
STAGEHAND_GODOT=/path/to/Godot \
STAGEHAND_RELEASE=/path/to/release-template npm test
```

Recorder memory measurements require an engine exposing static-memory counters;
release engines without them report that measurement as unavailable. Capture,
encoding, lifecycle and retrieval checks still run.

The runner exports a fixture PCK, copies the template beside it and runs it without
the project source or an editor/debugger connection. Set `STAGEHAND_GRAPHICAL=1`
when you want rendered checks and the desktop is available. These checks decode PNGs and inspect fixture
colors before and after input. Offscreen windows may take focus on macOS.
Test files run serially because parallel Godot exports can overwrite shared
temporary output.

Network checks use a non-loopback local IPv4 address and skip explicitly if none
is available. They need no second machine or firewall changes.

`STAGEHAND_REQUIRE_NON_DOTNET=1` additionally verifies that the selected engine has
no C# support.

`STAGEHAND_KEEP_FIXTURE=1` retains staged files/logs for diagnosis. The test
suite uses temporary projects; do not point tests at an active game's state.

The fixtures run without an attached editor debugger. When using Stagehand from
an editor, invalid dynamic source can pause it under normal break-on-error behavior.
See [runtime GDScript](protocol.md#runtime-gdscript) for execution limits.

Use `node --check` for edited JavaScript. Use
[GDQuest’s GDScript Formatter](https://github.com/GDQuest/GDScript-formatter)
for GDScript formatting and linting (`gdscript-formatter --verify-structure` and
`gdscript-formatter lint`). The repository's `.editorconfig` sets a 100-column
target for code. Style checks are distinct from Godot runtime checks.

## Restricted builds

Use `bridge.enable` to choose which tools a running game offers. Use a
restricted build when a tool's **code must not ship at all**. For example,
a mod might need scene queries, property reads and input, but no script
compiler or arbitrary method calls.

From your game directory, with Stagehand checked out in `stagehand/`:

```sh
node stagehand/tools/restrict.mjs --output ./addon --features scene,object.read,input
```

Use `--features ""` for game services only. For a build script, the
equivalent of the first command is:

```js
import { buildStagehand } from './stagehand/tools/restrict.mjs';

await buildStagehand({ output: './addon', features: ['scene', 'object.read', 'input'] });
```

The output directory must be new and its parent must exist. Ship only that
directory as the addon, including its MIT license. Keep the full checkout
outside the exported project. For a [custom client](../addons/stagehand/README.md#ship-game-types),
pass the same output directory as `addon` to `buildClient` so the types match.

The builder includes the shared bridge, transport, client, guide and selected
scripts with their UIDs. It generates `catalog.gd` and records the available
features in the declarations. Call `bridge.enable` before listening to
select tools from that set. Asking for an unavailable tool fails setup.

- Choose from `runtime`, `scene`, `object.read`, `screen`, `input`, `conditions`
  and `record.properties`. Use comma-separated names on the command line.
- Restricted builds target Godot 4.5+ with native JSON and signal callbacks.
  They omit the runtime script generator, evaluator, reflected setters and
  arbitrary method invocation. Registered service methods still work. See [the feature table](security.md).
- Run `node --test client/test/{restricted,conditions,signatures}.test.mjs` with the fixture environment
  above to verify both artifact contents and live behavior.

## Compatibility and limits

The package version follows the client and addon release. The wire version
changes only for incompatible protocol changes. Keep `PROTOCOL_VERSION` in
`bridge.gd`, `protocolVersion` in `client.mjs`, the session type and the
[wire reference](protocol.md) in sync. Each game service versions its own contract.

The addon selects its JSON value codec and signal adapter at startup. Godot 4.3
uses compatibility scripts for native value conversion and variable-arity
signals. Modern engines use the native implementations when available. Run the
fixture and export checks against the engine and matching template you ship.

Release builds may omit native argument metadata. Screenshots require a rendered
viewport, and image readback/PNG encoding can block the main thread. Injected mouse
events do not move the OS cursor. See [the protocol](protocol.md) for details.

Graphical/export checks have focused on macOS arm64. Captured-mouse gameplay,
DPI/scaled windows and non-macOS exports need further qualification. Secondary-window
input routing, IME composition, gamepad/touch, pause/step and replay are not implemented.
