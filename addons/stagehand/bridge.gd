extends Node
## Explicitly started Stagehand connection; no editor or debugger is required.

signal connection_closed(peer: WebSocket)

const Values = preload("values.gd")
const Operation = preload("operation.gd")
const Failure = preload("failure.gd")
const Features = preload("features.gd")
const Listener = preload("listener.gd")
const Http = preload("http.gd")
const WebSocket = preload("websocket.gd")

const PROTOCOL_VERSION := 2
const MAX_PEERS := 8
const AUTH_TIMEOUT_MS := 5000

## Display name for HTTP discovery. Set before calling start().
var app_name := ""
var native_codec: RefCounted
var signal_factory: GDScript

var _server := Listener.new()
var _assets: Dictionary = { }
var _http: Http
var _rpc := JSONRPC.new()
var _peers: Dictionary = { }
var _native: Dictionary = { }
var _objects: Dictionary = { }
var _next_object := 0
var _token := ""
var _instance := ""
var _values: Values
var _features: Features
var _selected: Array[String] = []
var _request_peer: WebSocket
var _scene_id := 0
var _world_generation := 0


func _init() -> void:
	Features.Catalog.configure(self)
	_values = Values.new(self)
	_instance = Crypto.new().generate_random_bytes(16).hex_encode()
	process_mode = Node.PROCESS_MODE_ALWAYS
	set_process(false)


func start(token: String, port: int = 0, bind_address: String = "127.0.0.1") -> Error:
	if token.is_empty():
		return ERR_INVALID_PARAMETER

	return _start(token, port, bind_address)


## Start a loopback listener without a token.
func start_local(port: int = 0) -> Error:
	return _start("", port, "localhost")


func _start(token: String, port: int, bind_address: String) -> Error:
	if _server.is_listening():
		return ERR_INVALID_PARAMETER

	var result := _server.listen(port, bind_address)
	if result != OK:
		return result

	_token = token
	_http = Http.new(_assets, bind_address, app_name, not token.is_empty())
	set_process(true)

	return OK


func get_port() -> int:
	return _server.get_local_port()


## Publish the bundled assets. Mod packs can supply their own resource paths.
func serve_client(
	game_doc_path: String = "",
	client_path: String = "",
	api_path: String = "",
	types_path: String = "",
	stagehand_types_path: String = "",
) -> Error:
	if _server.is_listening():
		return ERR_ALREADY_IN_USE

	var module: GDScript = Http
	var directory := module.resource_path.get_base_dir()
	if client_path.is_empty():
		client_path = directory.path_join("client.mjs")
		if types_path.is_empty() and FileAccess.file_exists(directory.path_join("client.d.mts")):
			types_path = directory.path_join("client.d.mts")

	if api_path.is_empty():
		api_path = directory.path_join("api.md")

	var files := {
		"/client.mjs": [client_path, "text/javascript; charset=utf-8"],
		"/api.md": [api_path, Http.MARKDOWN_MIME],
	}
	if not types_path.is_empty():
		files["/client.d.mts"] = [types_path, "text/plain; charset=utf-8"]

	if not stagehand_types_path.is_empty():
		files["/stagehand.d.mts"] = [stagehand_types_path, "text/plain; charset=utf-8"]

	if not game_doc_path.is_empty():
		files["/game.md"] = [game_doc_path, Http.MARKDOWN_MIME]

	var assets: Dictionary = { }
	for route: String in files:
		var file := FileAccess.open(files[route][0], FileAccess.READ)
		if file == null:
			return FileAccess.get_open_error()

		var length := file.get_length()
		if length > WebSocket.MESSAGE_LIMIT:
			return ERR_PARAMETER_RANGE_ERROR

		var bytes := file.get_buffer(length)
		if bytes.size() != length:
			return ERR_FILE_CANT_READ

		assets[route] = { "mime": files[route][1], "bytes": bytes }

	_assets = assets
	return OK


func enable(names: PackedStringArray, predicates: Dictionary = { }) -> Error:
	if _features != null:
		return ERR_ALREADY_IN_USE

	if not predicates.is_empty() and "conditions" not in names:
		return ERR_INVALID_PARAMETER

	if "record.methods" in names and "record.properties" not in names:
		return ERR_INVALID_PARAMETER

	for key: Variant in predicates:
		if (
			not key is String or key.is_empty()
			or not predicates[key] is Callable or not predicates[key].is_valid()
		):
			return ERR_INVALID_PARAMETER

	for name: String in names:
		if name not in Features.AVAILABLE:
			return ERR_INVALID_PARAMETER

	for name: String in Features.AVAILABLE:
		if name in names:
			_selected.append(name)

	_features = Features.new()
	_features.install(self, PackedStringArray(_selected), predicates)

	return OK


func configuration() -> Dictionary:
	return {
		"configured": _features != null,
		"available": Features.AVAILABLE.keys(),
		"selected": _selected.duplicate(),
	}


func stop() -> void:
	var peers := _peers.keys()
	_peers.clear()
	_server.stop()
	_http = null
	set_process(false)

	for peer: WebSocket in peers:
		peer.close(1001, "Stagehand connection stopped")
		peer.poll()
		peer.abort()
		connection_closed.emit(peer)

	_prune_signals()


func _exit_tree() -> void:
	stop()
	_rpc.free()


## A published interface is a value distinct from its owner, even on the same node.
class Service extends RefCounted:
	var bridge: Node
	var id: String


	func publish(event: String, value: Variant, at: Dictionary = { }) -> void:
		bridge.publish_event(id, event, value, at)


	func retire() -> void:
		bridge.retire_reference(id)


static func handler(callback: Callable) -> Operation.Handler:
	var adapter := Operation.Handler.new()
	adapter.callback = callback
	return adapter


func expose(label: String, owner: Object, definition: Dictionary) -> Service:
	return _register(owner, label, definition, false)


func provide_tool(name: String, owner: Object, definition: Dictionary) -> Service:
	return _register(owner, name, definition, true)


func _register(target: Object, label: String, definition: Dictionary, tool: bool) -> Service:
	var operations: Dictionary = { }
	var info: Dictionary = definition.get("operation_info", { }).duplicate(true)
	var declared: Dictionary = definition.get("operations", { })
	for key: String in declared:
		if tool:
			operations[key] = declared[key]
			continue

		var operation := Operation.new()
		var details: Dictionary = info.get(key, { })
		var error := operation.prepare(declared[key], details)
		if not error.is_empty():
			push_error("Stagehand %s.%s: %s" % [label, key, error])
			return null

		if not details.is_empty():
			info[key] = details
		operations[key] = operation

	var service := Service.new()
	service.bridge = self
	_next_object += 1
	var handle := "%s:%d" % [_instance, _next_object]
	service.id = handle

	var discoverable: bool = definition.get("listed", true)
	_objects[handle] = {
		"target": weakref(target),
		"service": service,
		"label": label,
		"contract": definition.get("contract", label),
		"tool": tool,
		"operations": operations,
		"observer": definition.get("observe", Callable()),
		"events": PackedStringArray(definition.get("events", [])),
		"conditions": definition.get("conditions", { }),
		"discoverable": discoverable,
		"operation_info": info,
		"version": definition.get("version", "1"),
		"native_signals": { },
	}

	if target is Node and not target.tree_exiting.is_connected(_unregister_target):
		target.tree_exiting.connect(_unregister_target.bind(target), CONNECT_ONE_SHOT)

	if discoverable:
		_broadcast("services.added", _describe(handle))

	return service


func fail(code: int, message: String) -> Failure:
	return Failure.new(code, message)


func request_peer() -> WebSocket:
	return _request_peer if is_peer_active(_request_peer) else null


## A captured caller can start closing before connection_closed is emitted.
func is_peer_active(peer: Object) -> bool:
	return (_peers.has(peer) and _peers[peer].authenticated and peer.state == WebSocket.State.OPEN)


func encode_reference(target: Object, peer: Object) -> Variant:
	if target is Service:
		if target.bridge != self or not _objects.has(target.id):
			return fail(Failure.UNKNOWN_HANDLE, "Expired service")

		if peer != null and not _objects[target.id].discoverable:
			_peers[peer].unlisted[target.id] = true

		return { "$ref": target.id, "$service": _describe(target.id) }

	return { "$ref": reference(target) }


func service_condition(service: Variant, key: Variant) -> Callable:
	if not service is Service or service.bridge != self or not _objects.has(service.id):
		return Callable()

	return _objects[service.id].conditions.get(key, Callable())


func is_native(value: Variant) -> bool:
	return value is Object and is_instance_valid(value) and not value is Service


func reference(target: Object) -> String:
	var id := target.get_instance_id()
	if _native.has(id):
		return _native[id]

	_next_object += 1
	var handle := "%s:%d" % [_instance, _next_object]
	_native[id] = handle
	_objects[handle] = {
		"target": weakref(target),
		"native_id": id,
		"service": null,
		"discoverable": false,
		"native_signals": { },
	}
	if target is Node and not target.tree_exiting.is_connected(_unregister_target):
		target.tree_exiting.connect(_unregister_target.bind(target), CONNECT_ONE_SHOT)

	return handle


func resolve_object(handle: Variant) -> Variant:
	if not handle is String or not _objects.has(handle):
		return fail(Failure.UNKNOWN_HANDLE, "Unknown or expired object")

	var target: Object = _objects[handle].target.get_ref()

	if not is_instance_valid(target):
		return fail(Failure.UNKNOWN_HANDLE, "Unknown or expired object")

	return _objects[handle].service if _objects[handle].service else target


func retire_reference(handle: String) -> void:
	if not _objects.has(handle):
		return

	var entry: Dictionary = _objects[handle]
	_disconnect_signals(entry)
	_objects.erase(handle)
	if not entry.service:
		_native.erase(entry.native_id)
	for peer: WebSocket in _peers:
		var state: Dictionary = _peers[peer]
		for subscription: String in state.subscriptions.keys():
			if state.subscriptions[subscription].id == handle:
				state.subscriptions.erase(subscription)

		if (
			state.authenticated
			and (entry.discoverable or not entry.service or state.unlisted.erase(handle))
		):
			if state.has("batch_retirements"):
				state.batch_retirements.append(handle)
			else:
				_notify(peer, "references.retired", { "id": handle })


func _unregister_target(target: Object) -> void:
	for handle: String in _objects.keys():
		if _objects[handle].target.get_ref() == target:
			retire_reference(handle)


func _disconnect_signals(entry: Dictionary) -> void:
	var target: Object = entry.target.get_ref()
	if is_instance_valid(target):
		for event: String in entry.native_signals:
			var callback: Callable = entry.native_signals[event]
			if target.is_connected(event, callback):
				target.disconnect(event, callback)

	entry.native_signals.clear()


func _prune_signals() -> void:
	for handle: String in _objects:
		var entry: Dictionary = _objects[handle]
		for event: String in entry.native_signals.keys():
			var used := false
			for state: Dictionary in _peers.values():
				for subscription: Dictionary in state.subscriptions.values():
					if subscription.id == handle and subscription.event == event:
						used = true

			if not used:
				var target: Object = entry.target.get_ref()
				if (
					is_instance_valid(target)
					and target.is_connected(event, entry.native_signals[event])
				):
					target.disconnect(event, entry.native_signals[event])
				entry.native_signals.erase(event)


func _listen_signal(handle: String, event: String) -> Variant:
	var entry: Dictionary = _objects[handle]
	if entry.service:
		if event in entry.events:
			return null

		return fail(Failure.INVALID_PARAMS, "Unknown service event")

	if entry.native_signals.has(event):
		return null

	var target: Object = entry.target.get_ref()
	if "object.signals" not in _selected:
		return fail(Failure.INVALID_PARAMS, "Native signals are unavailable")

	if not target.has_signal(event):
		return fail(Failure.INVALID_PARAMS, "Unknown registered event or signal")

	# COMPAT SHIM: Godot 4.3 cannot parse an inline variadic callback.
	# Without 4.3 support, inline that callback and remove the signal factory.
	var listener := func(args: Array):
		publish_event(handle, event, args)

	var callback: Callable = signal_factory.create(target, event, listener)
	if not callback.is_valid():
		return fail(Failure.RESOURCE_LIMIT, "Cannot create native signal callback")

	if target.connect(event, callback) != OK:
		return fail(Failure.RESOURCE_LIMIT, "Cannot subscribe to signal")

	entry.native_signals[event] = callback

	return null


func publish_event(handle: String, event: String, value: Variant, at: Dictionary = { }) -> void:
	if (
		not _objects.has(handle)
		or (
			event not in _objects[handle].get("events", [])
			and not _objects[handle].native_signals.has(event)
		)
	):
		return

	var event_clock := _clock() if at.is_empty() else at
	for peer: WebSocket in _peers:
		var state: Dictionary = _peers[peer]
		for subscription: String in state.subscriptions:
			var entry: Dictionary = state.subscriptions[subscription]
			if entry.id == handle and entry.event == event:
				_notify(
					peer,
					"events.published",
					_event_params(subscription, handle, event, value, event_clock),
				)


## Preflight the same event envelope and serializer used by publish().
func publication_error(handle: String, event: String, value: Variant, at: Dictionary) -> Variant:
	var longest_subscription := ""
	var longest_bytes := 0
	for state: Dictionary in _peers.values():
		for subscription: String in state.subscriptions:
			var entry: Dictionary = state.subscriptions[subscription]
			if entry.id == handle and entry.event == event:
				var size := JSON.stringify(subscription).to_utf8_buffer().size()
				if size > longest_bytes:
					longest_bytes = size
					longest_subscription = subscription

	var params := _event_params(longest_subscription, handle, event, value, at)
	var encoded: Variant = _values.encode(params)
	if encoded is Failure:
		return encoded

	var message: Variant = _serialize(_rpc.make_notification("events.published", encoded))

	return message if message is Failure else null


func _event_params(
	subscription: String,
	handle: String,
	event: String,
	value: Variant,
	at: Dictionary,
) -> Dictionary:
	return {
		"subscription": subscription,
		"id": handle,
		"event": event,
		"value": value,
		"clock": at,
	}


## Observation metadata shared by core and game-owned endpoints.
func clock() -> Dictionary:
	return _clock()


func _clock() -> Dictionary:
	var scene := get_tree().current_scene
	var scene_id: int = scene.get_instance_id() if scene != null else 0

	if scene_id != _scene_id:
		_scene_id = scene_id
		_world_generation += 1

	return {
		"instance": _instance,
		"world_generation": _world_generation,
		"physics_tick": Engine.get_physics_frames(),
		"process_frame": Engine.get_process_frames(),
		"render_frame": Engine.get_frames_drawn(),
		"phase": "physics" if Engine.is_in_physics_frame() else "process",
		"monotonic_us": str(Time.get_ticks_usec()),
	}


func _process(_delta: float) -> void:
	_accept_connection()

	for peer: WebSocket in _peers.keys():
		if _peers.has(peer):
			_poll_peer(peer)

	for handle: String in _objects.keys():
		if _objects[handle].target.get_ref() == null:
			retire_reference(handle)


func _accept_connection() -> void:
	var connection := _server.take_connection()
	if connection == null:
		return

	if _peers.size() >= MAX_PEERS:
		connection.disconnect_from_host()
		return

	var peer := WebSocket.new(connection, _http)
	_peers[peer] = {
		"authenticated": false,
		"subscriptions": { },
		"unlisted": { },
		"codec": Values.new(self, peer),
		"auth_deadline": Time.get_ticks_msec() + AUTH_TIMEOUT_MS,
	}


func _poll_peer(peer: WebSocket) -> void:
	peer.poll()
	if peer.state == WebSocket.State.CLOSED:
		_peers.erase(peer)
		connection_closed.emit(peer)
		_prune_signals()
		return

	if peer.state != WebSocket.State.OPEN:
		return

	var session: Dictionary = _peers[peer]
	if not session.authenticated and Time.get_ticks_msec() >= session.auth_deadline:
		peer.close(1008, "Authentication deadline")
		return

	for bytes: PackedByteArray in peer.take_messages():
		if not _peers.has(peer) or peer.state != WebSocket.State.OPEN:
			break

		var parser := JSON.new()
		if bytes.find(0) >= 0 or parser.parse(bytes.get_string_from_utf8()) != OK:
			_send(peer, _rpc.make_response_error(Failure.PARSE_ERROR, "Invalid JSON"))
			continue

		# A later call in a batch can retire a reference in an earlier reply.
		# Send that retirement after the reply to this caller only.
		if parser.data is Array:
			session.batch_retirements = []

		var response: Variant = _request(peer, parser.data)
		if response != null:
			_send(peer, response)

		if parser.data is Array and _peers.has(peer):
			for handle: String in session.batch_retirements:
				_notify(peer, "references.retired", { "id": handle })

			session.erase("batch_retirements")

	peer.flush()


func _request(peer: WebSocket, request: Variant) -> Variant:
	if request is Array:
		if request.is_empty() or request.size() > 64:
			return _rpc.make_response_error(
				Failure.INVALID_REQUEST,
				"Batch must contain 1..64 requests",
			)

		var responses: Array = []
		for item: Variant in request:
			if not _peers.has(peer) or peer.state != WebSocket.State.OPEN:
				break

			var response: Variant = (
				_rpc.make_response_error(Failure.INVALID_REQUEST, "Nested batch")
				if item is Array
				else _request(peer, item)
			)
			if response != null:
				responses.append(response)

		return responses if not responses.is_empty() else null

	if (
		not request is Dictionary or request.get("jsonrpc") != "2.0"
		or not request.get("method") is String
	):
		return _rpc.make_response_error(Failure.INVALID_REQUEST, "Expected a JSON-RPC 2.0 request")

	var id: Variant = request.get("id")
	if (
		request.has("id")
		and not (
			id == null or id is String
			or (id is float and is_finite(id) and id == floor(id)) or id is int
		)
	):
		return _rpc.make_response_error(Failure.INVALID_REQUEST, "Invalid request ID")

	var result: Variant
	if not request.get("params", { }) is Dictionary:
		result = Failure.new(Failure.INVALID_PARAMS, "This API uses named Dictionary parameters")
	else:
		var params: Variant = _values.decode(request.get("params", { }))
		if params is Failure:
			result = params
		elif not params is Dictionary:
			result = fail(Failure.INVALID_PARAMS, "Expected named parameters")
		else:
			result = _dispatch(peer, request.method, params)

	if not request.has("id"):
		return null

	if result is Failure:
		return _rpc.make_response_error(result.code, result.message, id)

	var encoded: Variant = _peers[peer].codec.encode(result) if _peers.has(peer) else null
	if encoded is Failure:
		var response := _rpc.make_response_error(encoded.code, encoded.message, id)
		if request.method == "service.invoke":
			response.error.data = { "submitted": true }

		return response

	return _rpc.make_response(encoded, id)


func _dispatch(peer: WebSocket, method: String, params: Dictionary) -> Variant:
	var state: Dictionary = _peers[peer]
	if method == "session.hello":
		if not _token.is_empty() and params.get("token") != _token:
			return Failure.new(Failure.AUTHENTICATION_FAILED, "Authentication failed")

		if params.get("protocol") != PROTOCOL_VERSION:
			return fail(Failure.UNSUPPORTED_PROTOCOL, "Unsupported protocol version")

		state.authenticated = true

		return {
			"protocol": PROTOCOL_VERSION,
			"instance": _instance,
			"engine": Engine.get_version_info(),
			"clock": _clock(),
			"physics_ticks_per_second": Engine.physics_ticks_per_second,
			"services": _list_services(),
			"features": _selected,
		}
	if not state.authenticated:
		return Failure.new(Failure.AUTHENTICATION_FAILED, "Authenticate with session.hello first")

	if method == "services.list":
		return _list_services()

	if method == "events.unsubscribe":
		var removed: bool = state.subscriptions.erase(params.get("subscription", ""))
		_prune_signals()

		return removed

	if method not in ["service.describe", "service.observe", "service.invoke", "events.subscribe"]:
		return Failure.new(Failure.METHOD_NOT_FOUND, "Unknown method: " + method)

	var handle: Variant = params.get("id")
	if (
		not handle is String or not _objects.has(handle)
		or _objects[handle].target.get_ref() == null
	):
		return Failure.new(Failure.UNKNOWN_HANDLE, "Unknown or expired object")

	var entry: Dictionary = _objects[handle]
	if not entry.service and method != "events.subscribe":
		return fail(Failure.INVALID_PARAMS, "Expected a service ID")

	match method:
		"service.describe":
			return _describe(handle)
		"service.observe":
			var value: Variant = entry.observer.call() if entry.observer.is_valid() else null
			if value is Failure:
				return value

			return { "id": handle, "value": value, "clock": _clock() }
		"service.invoke":
			var operation: Variant = params.get("operation")
			if not operation is String or not entry.operations.has(operation):
				return Failure.new(Failure.METHOD_NOT_FOUND, "Unknown registered operation")

			if not params.get("params", { }) is Dictionary:
				return Failure.new(
					Failure.INVALID_PARAMS,
					"Operation parameters must be a Dictionary",
				)

			_request_peer = peer
			var args: Dictionary = params.get("params", { })
			var result: Variant
			if entry.tool:
				var callback: Callable = entry.operations[operation]
				result = callback.call(args)
			else:
				var method_entry: Operation = entry.operations[operation]
				result = method_entry.invoke(args, peer)

			_request_peer = null

			return result
		"events.subscribe":
			if state.subscriptions.size() >= 128:
				return fail(Failure.RESOURCE_LIMIT, "Subscription limit reached")

			if not params.get("event") is String:
				return fail(Failure.INVALID_PARAMS, "Expected event name")

			var subscription: Variant = params.get("subscription")
			if (
				not subscription is String or subscription.is_empty()
				or subscription.to_utf8_buffer().size() > 64
				or state.subscriptions.has(subscription)
			):
				return fail(
					Failure.INVALID_PARAMS,
					"Expected a unique subscription ID (1-64 bytes)",
				)

			var error: Variant = _listen_signal(handle, params.event)
			if error is Failure:
				return error

			state.subscriptions[subscription] = { "id": handle, "event": params.event }

			return true

	return Failure.new(Failure.INTERNAL_ERROR, "Dispatch failed")


func _list_services() -> Array[Dictionary]:
	var objects: Array[Dictionary] = []
	for handle: String in _objects:
		if _objects[handle].target.get_ref() != null and _objects[handle].discoverable:
			objects.append(_describe(handle))

	return objects


func _describe(handle: String) -> Dictionary:
	var entry: Dictionary = _objects[handle]

	var description := {
		"id": handle,
		"label": entry.label,
		"contract": entry.contract,
		"operations": Array(PackedStringArray(entry.operations.keys())),
		"operation_info": entry.operation_info,
		"events": Array(entry.events),
		"conditions": Array(PackedStringArray(entry.conditions.keys())),
		"version": entry.version,
	}
	if entry.tool:
		description["tool"] = true

	return description


func _serialize(value: Variant) -> Variant:
	var message := JSON.stringify(value).to_utf8_buffer()
	if message.size() > WebSocket.MESSAGE_LIMIT:
		return fail(Failure.RESOURCE_LIMIT, "Message exceeds the 8 MiB transport limit")

	return message


func _send(peer: WebSocket, value: Variant) -> void:
	if peer.state != WebSocket.State.OPEN:
		return

	var message: Variant = _serialize(value)
	if message is Failure or peer.send_text(message) != OK:
		peer.close(1011, "Cannot deliver response")


func _notify(peer: WebSocket, method: String, params: Dictionary) -> void:
	var encoded: Variant = _peers[peer].codec.encode(params)
	if encoded is Failure:
		_send(
			peer,
			_rpc.make_notification(
				"stream.error",
				{
					"method": method,
					"subscription": params.get("subscription"),
					"id": params.get("id"),
					"code": encoded.code,
					"message": encoded.message,
				},
			),
		)
	else:
		_send(peer, _rpc.make_notification(method, encoded))


func _broadcast(method: String, params: Dictionary) -> void:
	for peer: WebSocket in _peers:
		if _peers[peer].authenticated:
			_notify(peer, method, params)
