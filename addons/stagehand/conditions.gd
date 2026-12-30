extends Node
## One passive wait per connection, independent of the Input writer.

const Failure = preload("failure.gd")
const WebSocket = preload("websocket.gd")

var _bridge: Node
var _predicates: RefCounted
var _service: RefCounted
var _next := 0
var _waiting: Dictionary = { }
var _last: Dictionary = { }


func _init(bridge: Node, predicates: RefCounted) -> void:
	_bridge = bridge
	_predicates = predicates
	process_mode = PROCESS_MODE_ALWAYS
	process_physics_priority = -10000


func _ready() -> void:
	_service = _bridge.provide_tool(
		"conditions",
		self,
		{
			"operations": { "wait_until": wait_until, "cancel": cancel, "status": status },
			"observe": _predicates.describe,
			"events": ["completed"],
		},
	)
	_bridge.connection_closed.connect(_disconnected)


func wait_until(params: Dictionary) -> Variant:
	if params.has("hold") or params.has("response"):
		return Failure.new(Failure.INVALID_PARAMS, "Passive waits cannot send input")

	var peer: WebSocket = _bridge.request_peer()
	if _waiting.has(peer):
		return Failure.new(Failure.RESOURCE_LIMIT, "This connection already has a pending wait")

	var plan: Variant = _predicates.prepare(params)
	if plan is Failure:
		return plan

	# A Script constructor can stop the bridge before admission.
	if peer == null or peer != _bridge.request_peer():
		return Failure.new(Failure.AUTHENTICATION_FAILED, "Wait connection closed")

	_next += 1
	var id := "%s:wait:%d" % [_service.id, _next]
	_waiting[peer] = {
		"id": id,
		"plan": plan,
		"start": Time.get_ticks_msec(),
		"condition": null,
		"seconds": 0.0,
		"pending": 0.0,
	}

	return { "action": id, "status": "accepted", "completionTimeoutMs": plan.budget + 10000 }


func _physics_process(delta: float) -> void:
	if _waiting.is_empty():
		return

	for peer: WebSocket in _waiting.keys():
		var wait: Dictionary = _waiting.get(peer, { })
		if wait.is_empty():
			continue

		wait.seconds += wait.pending
		wait.pending = 0.0
		if get_tree().paused:
			continue

		if _expired(wait):
			_finish(peer, "failed", "wall_time_budget")
			continue

		var result: Variant = _predicates.sample(wait.plan.evaluate, wait.seconds)
		if _waiting.get(peer, { }).get("id") != wait.id:
			continue

		if result is Failure:
			_finish(peer, "failed", "predicate_failed", result)
			continue

		wait.condition = result
		if _expired(wait):
			_finish(peer, "failed", "wall_time_budget")
		elif result.matched:
			_finish(peer, "completed", "condition_matched")
		elif wait.seconds >= wait.plan.limit:
			_finish(peer, "completed", "simulation_time_limit")
		else:
			wait.pending = delta


func _expired(wait: Dictionary) -> bool:
	return Time.get_ticks_msec() - wait.start >= wait.plan.budget


func _process(_delta: float) -> void:
	if _waiting.is_empty():
		return

	for peer: WebSocket in _waiting.keys():
		if _expired(_waiting[peer]):
			_finish(peer, "failed", "wall_time_budget")


func _finish(peer: WebSocket, outcome: String, reason: String, error: Failure = null) -> void:
	var wait: Dictionary = _waiting[peer]
	_waiting.erase(peer)
	var result := {
		"action": wait.id,
		"kind": "wait_until",
		"status": outcome,
		"reason": reason,
		"condition": wait.condition,
		"simulation_seconds": wait.seconds,
		"wall_ms": Time.get_ticks_msec() - wait.start,
	}
	if error != null:
		result["error"] = { "code": error.code, "message": error.message }

	_last[peer] = result
	_predicates.publish(_service, result)


func status(params: Dictionary) -> Variant:
	var peer: WebSocket = _bridge.request_peer()
	if _waiting.has(peer) and _waiting[peer].id == params.get("action"):
		return { "action": params.action, "status": "running" }

	if _last.has(peer) and _last[peer].action == params.get("action"):
		return _last[peer]

	return Failure.new(Failure.UNKNOWN_HANDLE, "Unknown wait for this connection")


func cancel(params: Dictionary) -> Variant:
	var peer: WebSocket = _bridge.request_peer()
	if _waiting.has(peer) and _waiting[peer].id == params.get("action"):
		_finish(peer, "cancelled", "requested")

	return status(params)


func _disconnected(peer: WebSocket) -> void:
	_waiting.erase(peer)
	_last.erase(peer)
