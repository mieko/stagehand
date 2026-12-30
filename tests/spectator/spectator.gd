extends Node

const Stagehand = preload("res://addons/stagehand/bridge.gd")

var bridge := Stagehand.new()
var red: Stagehand.Service
var blue: Stagehand.Service
var private_view: Stagehand.Service
var score := 0


func _ready() -> void:
	add_child(bridge)
	red = _view("RedTeam")
	if OS.get_environment("STAGEHAND_FEATURES") == "matches":
		blue = _view("BlueTeam")
		private_view = _view("Private", false)
		bridge.expose("Matches", self, { "operations": { "watch": watch, "finish": finish } })

	else:
		bridge.expose(
			"Other",
			self,
			{ "contract": "Spectator", "version": "1", "observe": snapshot },
		)
		_advance()

	if bridge.start(OS.get_environment("STAGEHAND_TOKEN")) == OK:
		print("STAGEHAND_READY ", bridge.get_port())


func _view(label: String, listed: bool = true) -> Stagehand.Service:
	return bridge.expose(
		label,
		self,
		{
			"contract": "Spectator",
			"version": "2",
			"observe": snapshot,
			"events": ["changed"],
			"listed": listed,
		},
	)


func _advance() -> void:
	# The observer has no operations. Local play continues between requests.
	score += 1
	red.publish("changed", null)
	get_tree().create_timer(0.08).timeout.connect(_advance)


func snapshot() -> Dictionary:
	return { "score": score, "players": [{ "at": Vector2(10, 20) }] }


func watch() -> Variant:
	return private_view


func finish() -> void:
	private_view.retire()
	private_view = _view("Private", false)
