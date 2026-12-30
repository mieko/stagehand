extends RefCounted
## Inspection only. Property getters are still game code.

const Failure = preload("failure.gd")

var bridge: Node


func _init(owner: Node) -> void:
	bridge = owner


func inspect_object(params: Dictionary) -> Variant:
	var target: Variant = params.get("target")
	if not bridge.is_native(target):
		return bridge.fail(Failure.INVALID_PARAMS, "Expected a live target reference")

	return {
		"class": target.get_class(),
		"properties": target.get_property_list(),
		"methods": target.get_method_list(),
		"signals": target.get_signal_list(),
	}


func property_info(params: Dictionary) -> Variant:
	var target: Variant = params.get("target")
	if (not bridge.is_native(target) or not params.get("property") is String):
		return bridge.fail(Failure.INVALID_PARAMS, "Expected a live target and property name")

	for entry: Dictionary in target.get_property_list():
		if entry.name == params.property:
			return entry

	return bridge.fail(Failure.INVALID_PARAMS, "Unknown property: " + params.property)


func get_property(params: Dictionary) -> Variant:
	var property: Variant = property_info(params)
	if property is Failure:
		return property

	return params.target.get(params.property)


## Query rows keep their structural fields. Missing properties stay absent.
func include_properties(node: Node, row: Dictionary, fields: Dictionary) -> void:
	if "visible_in_tree" in fields:
		if node is CanvasItem or node is Node3D:
			row["visible_in_tree"] = node.is_visible_in_tree()

		if fields.size() == 1:
			return

	for entry: Dictionary in node.get_property_list():
		var key := str(entry.name)
		if key in fields and key != "visible_in_tree" and not row.has(key):
			row[key] = node.get(key)


func operations() -> Dictionary:
	return { "inspect": inspect_object, "get": get_property }
