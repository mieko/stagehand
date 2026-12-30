extends "object_access.gd"
## Optional recorder path for synchronous method calls in full builds.

const Buffer = preload("property_recording_buffer.gd")

var _name: StringName
var _args: Array = []


func prepare(name: StringName, args: Variant) -> Variant:
	_name = name
	if not args is Array:
		return bridge.fail(Failure.INVALID_PARAMS, "Getter args must be an array of snapshot data")

	var buffer := Buffer.new(1, 1)
	buffer.begin(0, 0, 0, 0)
	if not buffer.write(0, args):
		return bridge.fail(Failure.INVALID_PARAMS, buffer.message)

	# The buffer validates transferable data; native duplication preserves container typing.
	_args = args.duplicate(true)
	_freeze(_args)

	return _args


func _freeze(value: Variant) -> void:
	if value is Array:
		for item: Variant in value:
			_freeze(item)

		value.make_read_only()
	elif value is Dictionary:
		for key: Variant in value:
			_freeze(key)
			_freeze(value[key])

		value.make_read_only()


func validated_read(object: Object) -> Variant:
	var error: Variant = _check_container_arguments(object)
	if error is Failure:
		return error

	return call_method({ "target": object, "method": str(_name), "args": _args })


func read(object: Object) -> Variant:
	return object.callv(_name, _args)


func _check_container_arguments(object: Object) -> Variant:
	for method: Dictionary in object.get_method_list():
		if method.name != _name:
			continue

		var arguments: Array = method.get("args", [])
		for index: int in mini(arguments.size(), _args.size()):
			var info: Dictionary = arguments[index]
			# COMPAT SHIM: 4.3 lacks PROPERTY_HINT_DICTIONARY_TYPE.
			# Without 4.3 support, use the container hint enums here.
			if (
				info.type not in [TYPE_ARRAY, TYPE_DICTIONARY]
				or info.get("hint_string", "").is_empty()
			):
				continue

			if typeof(_args[index]) != info.type:
				continue

			if _container_hint(_args[index]) != info.hint_string:
				return bridge.fail(
					Failure.INVALID_PARAMS,
					"Getter argument needs a matching typed container: " + info.hint_string,
				)

		return null

	return null


func _container_hint(value: Variant) -> String:
	if value is Array:
		return _element_hint(value.get_typed_builtin())

	if value is Dictionary:
		# COMPAT SHIM: named calls keep this file parseable on Godot 4.3.
		# Typed metadata gates this path to newer engines; dropping 4.3 allows direct calls.
		var key_type: int = Callable.create(value, "get_typed_key_builtin").call()
		var value_type: int = Callable.create(value, "get_typed_value_builtin").call()

		return _element_hint(key_type) + ";" + _element_hint(value_type)

	return ""


func _element_hint(type: int) -> String:
	return "Variant" if type == TYPE_NIL else type_string(type)
