extends RefCounted
## Bound native reads. Callers must select synchronous, side-effect-free getters.

enum Kind {
	PROPERTY,
	INDEXED,
	METHOD,
	SCRIPT,
}

const ObjectReader = preload("object_reader.gd")
const Failure = preload("failure.gd")

const SCHEMA_SIGNALS := [&"property_list_changed", &"script_changed"]

var target: WeakRef
var metadata: Dictionary = { }
var _bridge: Node
var _access: ObjectReader
var _kind: Kind
var _name: StringName
var _path: NodePath
var _methods: GDScript
var _method: RefCounted
var _dirty := false
var _scripts: RefCounted
var _evaluation: RefCounted


func _init(bridge: Node, scripts: RefCounted, methods: GDScript) -> void:
	_bridge = bridge
	_access = ObjectReader.new(bridge)
	_methods = methods
	_scripts = scripts


func bind(spec: Dictionary) -> Variant:
	var error: Variant = _select(spec)
	if error is Failure:
		return error

	if _kind == Kind.SCRIPT:
		return _bind_script(spec)

	var object: Variant = spec.get("object")
	if not _bridge.is_native(object):
		return _bridge.fail(Failure.INVALID_PARAMS, "Each read needs a live object reference")

	target = weakref(object)
	metadata.merge({ "object": _bridge.reference(object), "class": object.get_class() })
	if _kind == Kind.INDEXED:
		_path = NodePath(str(spec.indexed)).get_as_property_path()
		if _path.get_subname_count() == 0:
			return _bridge.fail(
				Failure.INVALID_PARAMS,
				"Expected a property path, not an empty node path",
			)

		_name = _path.get_subname(0)
	elif _kind == Kind.METHOD:
		if _methods == null:
			return _bridge.fail(Failure.INVALID_PARAMS, "Method readings are unavailable")

		_method = _methods.new(_bridge)
		var args: Variant = _method.prepare(_name, spec.get("args", []))
		if args is Failure:
			return args

		metadata["args"] = args

	for signal_name: StringName in SCHEMA_SIGNALS:
		object.connect(signal_name, invalidate)

	return _validated_read(object)


func _select(spec: Dictionary) -> Variant:
	var selectors: Array = ["property", "indexed", "method", "source"].filter(
		Callable.create(spec, "has"),
	)
	if (
		selectors.size() != 1 or (spec.has("args") and selectors[0] != "method")
		or (spec.has("bindings") and selectors[0] != "source")
	):
		return _bridge.fail(
			Failure.INVALID_PARAMS,
			"Choose one property, indexed path, method, or script source",
		)

	var selector: String = selectors[0]
	if selector == "source":
		if spec.has("object"):
			return _bridge.fail(Failure.INVALID_PARAMS, "Script readings use bindings, not object")

		_kind = Kind.SCRIPT
		metadata = { "selector": "script" }

		return null

	var name: Variant = spec[selector]
	if not (name is String or name is StringName or name is NodePath):
		return _bridge.fail(Failure.INVALID_PARAMS, "Expected a selector name")

	if str(name).is_empty() or str(name).length() > 128:
		return _bridge.fail(Failure.INVALID_PARAMS, "Selector names must contain 1..128 characters")

	_kind = ["property", "indexed", "method"].find(selector)
	_name = StringName(str(name))
	metadata = { selector: str(name) }

	return null


func _bind_script(spec: Dictionary) -> Variant:
	if _scripts == null:
		return _bridge.fail(Failure.INVALID_PARAMS, "Enable Script to use scripted readings")

	var prepared: Variant = _scripts.prepare(spec)
	if prepared is Failure:
		return prepared

	_evaluation = prepared

	return read()


func close() -> void:
	var object: Object = target.get_ref() if target != null else null
	if object != null:
		for signal_name: StringName in SCHEMA_SIGNALS:
			if object.is_connected(signal_name, invalidate):
				object.disconnect(signal_name, invalidate)

	_evaluation = null


func invalidate() -> void:
	_dirty = true


func read() -> Variant:
	if _kind == Kind.SCRIPT:
		var evaluation := _evaluation

		return evaluation.run()

	var object: Object = target.get_ref()
	if object == null:
		return _bridge.fail(Failure.UNKNOWN_HANDLE, "Read target was freed")

	if _dirty:
		_dirty = false
		return _validated_read(object)

	var value: Variant
	match _kind:
		Kind.PROPERTY:
			value = object.get(_name)
		Kind.INDEXED:
			value = object.get_indexed(_path)
		Kind.METHOD:
			value = _method.read(object)

	return _checked_value(object, value)


func _validated_read(object: Object) -> Variant:
	var value: Variant
	match _kind:
		Kind.PROPERTY:
			value = _access.get_property({ "target": object, "property": str(_name) })
		Kind.INDEXED:
			if not _has_property(object):
				return _bridge.fail(
					Failure.INVALID_PARAMS,
					"Unknown indexed root property: " + str(_name),
				)

			value = object.get_indexed(_path)
		Kind.METHOD:
			value = _method.validated_read(object)

	return _checked_value(object, value)


func _checked_value(object: Object, value: Variant) -> Variant:
	if not is_instance_valid(object):
		return _bridge.fail(Failure.UNKNOWN_HANDLE, "Read target was freed by its getter")

	# Native getters can refresh their property schema lazily during the read.
	if _dirty and _kind != Kind.METHOD:
		_dirty = false
		if not _has_property(object):
			return _bridge.fail(
				Failure.UNKNOWN_HANDLE,
				"Read property no longer exists: " + str(_name),
			)

	if _kind == Kind.INDEXED and value == null:
		return _bridge.fail(
			Failure.INVALID_PARAMS,
			"Indexed path is invalid or resolves to null; inspect its parent instead",
		)

	return value


func _has_property(object: Object) -> bool:
	return object.get_property_list().any(
		func(entry: Dictionary) -> bool:
			return entry.name == _name,
	)
