extends RefCounted

const Catalog = preload("catalog.gd")
const AVAILABLE = Catalog.FEATURES

# Node tools live under the bridge. Keep the RefCounted providers alive here.
var providers: Array[RefCounted] = []


func install(bridge: Node, names: PackedStringArray, named: Dictionary) -> void:
	var included: Dictionary = AVAILABLE
	var scripts: RefCounted
	if "script" in names:
		scripts = included.script.new(bridge)
		providers.append(scripts)
		bridge.provide_tool("script", scripts, { "operations": { "evaluate": scripts.evaluate } })

	var reader: RefCounted
	var access: RefCounted
	var operations := { }
	if "object.write" in names or "object.call" in names:
		var factory: GDScript = Catalog.ACCESS
		access = factory.new(bridge)
		if "object.write" in names:
			operations["set"] = access.set_property
		if "object.call" in names:
			operations["call"] = access.call_method

	if "object.read" in names:
		reader = access if access != null else included["object.read"].new(bridge)
		access = reader
		operations.merge(reader.operations())

	if access != null:
		providers.append(access)
		bridge.provide_tool("object", access, { "operations": operations })

	var predicates: RefCounted
	if "conditions" in names:
		var factory: GDScript = Catalog.PREDICATES
		predicates = factory.new(bridge, scripts, reader, named)
		var conditions: Node = included.conditions.new(bridge, predicates)
		conditions.name = "Conditions"
		bridge.add_child(conditions)

	if "input" in names:
		var input: Node = included.input.new(bridge, predicates)
		input.name = "InputEndpoint"
		bridge.add_child(input)

	if "record.properties" in names:
		var recorder: Node = included["record.properties"].new()
		recorder.name = "PropertyRecorder"
		bridge.add_child(recorder)
		recorder.install(bridge, scripts, Catalog.METHODS if "record.methods" in names else null)

	if "scene" in names:
		providers.append(included.scene.new(bridge, reader))

	for name: String in ["runtime", "screen"]:
		if name in names:
			providers.append(included[name].new(bridge))
