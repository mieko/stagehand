extends RefCounted

const Failure = preload("failure.gd")

var bridge: Node
var reader: RefCounted


func _init(owner: Node, property_reader: RefCounted) -> void:
	bridge = owner
	reader = property_reader
	bridge.provide_tool("scene", self, { "operations": { "current": current, "query": query } })


func current(_params: Dictionary) -> Dictionary:
	return { "root": bridge.get_tree().root, "scene": bridge.get_tree().current_scene }


func query(params: Dictionary) -> Variant:
	var parent: Variant = params.get("root", bridge.get_tree().root)
	if not parent is Node:
		return bridge.fail(Failure.INVALID_PARAMS, "Query root must be a live Node reference")

	var limit: Variant = params.get("limit", 100)
	if not (limit is float or limit is int) or limit < 1 or limit > 1000 or limit != floor(limit):
		return bridge.fail(Failure.INVALID_PARAMS, "Query limit must be an integer in 1..1000")

	var offset: Variant = params.get("offset", 0)
	if not (offset is float or offset is int) or offset < 0 or offset != floor(offset):
		return bridge.fail(Failure.INVALID_PARAMS, "Query offset must be a non-negative integer")

	var fields := { }
	if params.has("include"):
		if reader == null:
			return bridge.fail(Failure.INVALID_PARAMS, "Query include requires object.read")

		if not params.include is Array:
			return bridge.fail(Failure.INVALID_PARAMS, "Expected an array of property names")

		for field: Variant in params.include:
			if not field is String or field in ["", "$ref", "$godot", "$dictionary"]:
				return bridge.fail(Failure.INVALID_PARAMS, "Invalid query property name")

			fields[field] = true

	var queue: Array[Node] = [parent]
	var nodes: Array = []
	var visited := 0
	var matched := 0

	while visited < queue.size():
		if visited >= 10000:
			return bridge.fail(
				Failure.RESOURCE_LIMIT,
				"Query exceeds 10000 nodes; use a smaller root",
			)

		var node: Node = queue[visited]
		visited += 1

		if node.name.match(str(params.get("name", "*"))) and (
				not params.has("class") or node.is_class(str(params["class"]))
			):
			if matched >= offset + limit:
				return { "nodes": nodes, "more": true }

			if matched >= offset:
				var row := {
					"node": node,
					"name": str(node.name),
					"path": str(node.get_path()),
					"class": node.get_class(),
					"groups": node.get_groups(),
					"parent": node.get_parent(),
				}
				if not fields.is_empty():
					reader.include_properties(node, row, fields)

				nodes.append(row)

			matched += 1

		queue.append_array(node.get_children(bool(params.get("internal", false))))

	return { "nodes": nodes, "more": false }
