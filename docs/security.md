# Choosing what clients can do

Every connection to a bridge gets the same tools. Decide who can connect
and what the most powerful tool lets that person do.

- **Local debugging:** the full debug autoload allows arbitrary code
  execution in debug builds. Use it only on a machine you trust.
- **Player API:** start with [a bridge](../addons/stagehand/README.md#start-a-bridge)
  and no tools. Return only what a player should see and validate each move.
- **Menu automation:** add `scene`, `object.read` and `input` if appropriate.
  This allows more than menu access. Clients can inspect hidden state and
  trigger unbound actions.

## Built-in permissions

| Feature | Authority |
| --- | --- |
| `runtime` | Engine and game state including paths |
| `scene` | Discover nodes and their relationships |
| `screen` | Viewport details and screenshots |
| `object.read` | Inspect metadata and read native and script properties, including non-exported state. Normal getters run. |
| `object.signals` | Listen to native signals on known objects |
| `object.write` | Set properties and read back the result. Setters can run game code. |
| `object.call` | Invoke methods by name, potentially including filesystem or process operations |
| `input` | Inject keys, pointer events and named InputMap actions, including unbound actions |
| `conditions` | Sample game predicates before gameplay physics. Property checks require `object.read`. Script checks require `script`. |
| `record.properties` | Sample properties and indexed paths on native references. Retained recordings are shared. |
| `record.methods` | Add method calls to `record.properties`. A method named like a getter can still have side effects. |
| `script` | Compile and run GDScript, including scripted waits or tracks when those tools are enabled |

The [restricted builder](development.md#restricted-builds) omits executable modules
from the distribution. It does not sandbox a game callback or determine which
getters are safe. Check which developer actions the game registers in a
build with input enabled.

## Game services

Services expose declared operations, conditions and events separately from
their owners. Returning a native reference lets peers use every enabled
native operation on it. `listed: false` removes a service from discovery.
Knowing the ID suffices to address it. Check the caller's current authority
in the game, including when applying queued work. Do not accept script or
method names as a shortcut in an otherwise limited API.

Publishing a method doesn't grant access to the owner's other methods.
It works without `object.call` or `script`. See
[caller identity](../addons/stagehand/README.md#know-whos-asking) for the
distinction between the caller and the data it submits.

## Protect the connection

- `start_local()` trusts the machine, not an OS account. It listens on
  `127.0.0.1` and `::1` when available, on one port, with no token.
  Other users and processes on that computer can invoke the registered API.
  Use this mode when that is the intended access policy.
- `start(token)` requires a nonempty token and defaults to `127.0.0.1`.
  Pass `"localhost"` as the bind address to use both loopback families.
  Binding a wildcard or network interface can expose the listener to other
  machines. Keep private tokens out of webpages, logs and source control.

In either mode the HTTP server rejects WebSocket upgrades carrying **any**
`Origin` field, even an empty field or `null`. This prevents ordinary browser
pages from opening RPC connections. Native clients omit the field. Loopback
bindings also require a loopback HTTP `Host`. Preserve both checks through
any proxy. Do not forward a tokenless listener to untrusted machines.

HTTP discovery and any configured client and API reference are public to
clients that can reach the listener. Package public files for these routes.
RPC authentication applies to the WebSocket session.

An authenticated connection URL contains a secret after `#token=`. The client
sends it in the RPC handshake. Clipboard history, chats, browser history and
scripts can retain the whole URL. Give it only to a trusted recipient. Use
the bare origin for documentation and downloads.

Stagehand serves plain HTTP and WebSocket. Tokens and game traffic are
unencrypted. For remote access, use a trusted network, an encrypted tunnel,
or a TLS proxy. Mount Stagehand at the root, forward HTTP/1.1 upgrades on
`/rpc` and preserve the incoming `Origin` check. For a loopback backend use
its loopback host and port as the upstream `Host`.
See [remote setup](../addons/stagehand/README.md#remote-connections).

## Timeouts do not stop code

Calls, getters and scripts run on the game's main thread. An endless loop or
blocking call can freeze the game and its connector. A timeout cannot interrupt
that code or roll back changes already made. Message and connection limits
do not make untrusted scripts safe to run.

A timeout or lost connection also does not mean an action failed to happen.
Do not automatically replay an uncertain action. Game-owned operations must
provide their own completion and cancellation behavior.
