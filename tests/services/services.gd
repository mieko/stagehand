extends Node

const Stagehand = preload("res://addons/stagehand/bridge.gd")

signal changed

var bridge := Stagehand.new()
var roster: Stagehand.Service
var placement: Stagehand.Service
var placed := false
var writer: Object


func _ready() -> void:
	add_child(bridge)
	var names := OS.get_environment("STAGEHAND_FEATURES").split(",", false)
	if bridge.enable(names) != OK:
		push_error("Invalid fixture profile")
		return

	bridge.expose("input", self, { "contract": "GameControls" })
	roster = bridge.expose(
		"close",
		self,
		{
			"contract": "Roster",
			"version": "1",
			"operations": { "lookup": Stagehand.handler(lookup), &"reset": reset },
			"observe": observe,
			"events": ["changed"],
		},
	)
	reset()
	if bridge.start(OS.get_environment("STAGEHAND_TOKEN")) == OK:
		print("STAGEHAND_READY ", bridge.get_port())


func reset() -> void:
	if placement:
		placement.retire()

	placed = false
	placement = bridge.expose(
		"placement",
		self,
		{
			"contract": "Placement",
			"version": "1",
			"listed": false,
			"operations": { "place": Stagehand.handler(place) },
			"conditions": { "placed": is_placed },
			"observe": observe,
			"events": ["changed"],
		},
	)


func is_placed() -> bool:
	return placed


func observe() -> Dictionary:
	return { "placed": placed }


func lookup(_params: Dictionary, caller: Object) -> Dictionary:
	return { "node": self, "view": placement, "mine": writer == caller }


func place(params: Dictionary, caller: Object) -> bool:
	writer = caller
	placed = params.view == placement and params.node == self
	changed.emit()
	roster.publish("changed", placed)
	placement.publish("changed", placed)
	return placed
