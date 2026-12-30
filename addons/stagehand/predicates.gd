extends RefCounted
## Both passive waits and held input sample the same condition before gameplay.

const Failure = preload("failure.gd")
const Values = preload("values.gd")

var _bridge: Node
var _values: Values
var _scripts: RefCounted
var _reader: RefCounted
var _named: Dictionary


func _init(bridge: Node, scripts: RefCounted, reader: RefCounted, named: Dictionary) -> void:
	_bridge = bridge
	_values = Values.new(bridge)
	_scripts = scripts
	_reader = reader
	_named = named.duplicate()


func describe() -> Dictionary:
	return { "names": _named.keys(), "property": _reader != null, "script": _scripts != null }


func prepare(params: Dictionary) -> Variant:
	var limit: Variant = params.get("max_simulation_seconds")
	var budget: Variant = params.get("max_wall_ms", 10000)
	if not (limit is float or limit is int) or not is_finite(limit) or limit <= 0:
		return Failure.new(
			Failure.INVALID_PARAMS,
			"max_simulation_seconds must be positive and finite",
		)

	if (
		not (budget is float or budget is int)
		or not is_finite(budget) or budget < 1 or budget > 60000
	):
		return Failure.new(Failure.INVALID_PARAMS, "max_wall_ms must be in 1..60000")

	var evaluate: Variant = _bind(params)
	if evaluate is Failure:
		return evaluate

	return { "evaluate": evaluate, "limit": float(limit), "budget": budget }


func _bind(params: Dictionary) -> Variant:
	if not params.has("until"):
		if _scripts == null:
			return Failure.new(Failure.INVALID_PARAMS, "Expected until; Script is unavailable")

		var evaluation: Variant = _scripts.prepare(params)
		if evaluation is Failure:
			return evaluation

		return func():
			return evaluation.run()

	var until: Variant = params.until
	if not until is Dictionary or params.has("source") or params.has("bindings"):
		return Failure.new(Failure.INVALID_PARAMS, "Use one condition: until or source")

	if until.has("service"):
		if until.size() != 2 or not until.get("name") is String:
			return Failure.new(Failure.INVALID_PARAMS, "Expected service and condition name")

		if not _bridge.service_condition(until.service, until.name).is_valid():
			return Failure.new(Failure.INVALID_PARAMS, "Unknown service condition")

		return _check_service.bind(until.service, until.name)

	if until.has("name"):
		if until.size() != 1 or not until.name is String or not _named.has(until.name):
			return Failure.new(Failure.INVALID_PARAMS, "Unknown or ambiguous named condition")

		return _check.bind(_named[until.name])

	if _reader == null:
		return Failure.new(Failure.INVALID_PARAMS, "Property conditions require object.read")

	if until.size() != 3 or not until.has_all(["object", "property", "equals"]):
		return Failure.new(Failure.INVALID_PARAMS, "Expected object, property and equals")

	if typeof(until.equals) not in [TYPE_BOOL, TYPE_STRING, TYPE_FLOAT, TYPE_INT]:
		return Failure.new(Failure.INVALID_PARAMS, "Compare with a boolean, string or number")

	var info: Variant = _reader.property_info(
		{ "target": until.object, "property": until.property }
	)
	if info is Failure:
		return info

	return _compare.bind(_bridge.reference(until.object), until.property, until.equals)


func _check_service(service: RefCounted, key: String) -> Variant:
	return _check(_bridge.service_condition(service, key))


func _check(predicate: Callable) -> Variant:
	if not predicate.is_valid():
		return Failure.new(Failure.UNKNOWN_HANDLE, "Condition owner was freed")

	var result: Variant = predicate.call()
	if result is bool:
		return { "matched": result, "value": result }

	return result


func _compare(handle: String, property: String, expected: Variant) -> Variant:
	var target: Variant = _bridge.resolve_object(handle)
	if target is Failure:
		return target

	var value: Variant = target.get(property)
	if value is StringName:
		value = str(value)

	if (
		typeof(expected) != typeof(value)
		and not ((expected is int or expected is float) and (value is int or value is float))
	):
		return Failure.new(Failure.INVALID_PARAMS, "Property and comparison types differ")

	return { "matched": value == expected, "value": value }


func sample(evaluate: Callable, seconds: float) -> Variant:
	var result: Variant = evaluate.call()
	if result is Failure:
		return result

	if not result is Dictionary or not result.get("matched") is bool or not result.has("value"):
		return Failure.new(
			Failure.INVALID_PARAMS,
			"Predicate must return {matched: bool, value: Variant}",
		)

	var value: Variant = _values.snapshot(result.value)
	if value is Failure:
		return value

	return {
		"matched": result.matched,
		"value": value,
		"clock": _bridge.clock(),
		"phase": "physics_before",
		"simulation_seconds": seconds,
	}


func publish(service: RefCounted, result: Dictionary) -> void:
	var at: Dictionary = _bridge.clock()
	var error: Variant = _bridge.publication_error(service.id, "completed", result, at)
	if error is Failure:
		result.status = "failed"
		result.reason = "unsupported_result"
		result["error"] = { "code": error.code, "message": error.message }
		if result.condition != null:
			result.condition.erase("value")

	service.publish("completed", result, at)
