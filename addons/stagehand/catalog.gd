extends RefCounted

const PREDICATES = preload("predicates.gd")
const METHODS = preload("method_reader.gd")
const ACCESS = preload("object_access.gd")
const FEATURES := {
	"runtime": preload("runtime.gd"),
	"scene": preload("scene_tree.gd"),
	"object.read": preload("object_reader.gd"),
	"object.write": ACCESS,
	"object.call": ACCESS,
	"object.signals": null,
	"screen": preload("screen.gd"),
	"input": preload("input.gd"),
	"script": preload("script.gd"),
	"conditions": preload("conditions.gd"),
	"record.properties": preload("property_recorder.gd"),
	"record.methods": METHODS,
}


static func configure(bridge: Node) -> void:
	preload("compatibility.gd").new().apply(bridge)
