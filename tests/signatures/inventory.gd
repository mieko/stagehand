extends Node

const Stagehand = preload("res://addons/stagehand/bridge.gd")

var bridge := Stagehand.new()
var calls := 0
var writer: Object
var view: Stagehand.Service


class Helper extends Node:
	func ping() -> bool:
		return true


var helper := Helper.new()


func _ready() -> void:
	add_child(bridge)
	add_child(helper)
	var operations := {
		"equip": equip_item,
		"drop": drop,
		"items": items,
		"echo": echo,
		"packet": packet,
		"broken": mutate,
		"counter": counter,
		"then": counter,
		"observe": counter,
		"toJSON": counter,
		"__proto__": counter,
		"$ref": echo,
		"view": get_view,
		"signed": Stagehand.handler(deliver),
		"assigned": Stagehand.handler(deliver),
		"named": Stagehand.handler(deliver),
		"labels": Stagehand.handler(labels),
		"raw": Stagehand.handler(deliver),
		"writerActive": writer_active,
		"helper": helper.ping,
		"removeHelper": remove_helper,
		"large": large,
		"noArgs": no_args,
		"fraction": fraction,
		"values": values,
		"invalid": invalid,
		"say-hi": echo,
	}
	view = bridge.expose(
		"Private",
		self,
		{ "listed": false, "operations": { "$dictionary": echo } },
	)
	var parameter := { "name": "flag", "type": "bool", "optional": true }
	var info := {
		"signed": { "signature": { "parameters": [parameter], "returns": "dictionary" } }
	}
	var assigned := { }
	assigned.signature = info.signed.signature
	info["assigned"] = assigned
	var named := { &"name": "flag", &"type": "bool", &"optional": true }
	var strings := { &"array": "string" }
	info["labels"] = {
		"signature": { "parameters": [{ &"name": "names", &"type": strings }], "returns": strings }
	}
	info["named"] = { &"signature": { &"parameters": [named], &"returns": "dictionary" } }
	bridge.expose(
		"Inventory",
		self,
		{ "operation_info": info, "operations": operations, "events": ["completed"] },
	)
	operations.clear()
	parameter.name = "different"
	if bridge.start(OS.get_environment("STAGEHAND_TOKEN")) == OK:
		print("STAGEHAND_READY ", bridge.get_port())


func counter() -> int:
	return calls


func equip_item(slot: int, item: String) -> bool:
	calls += 1
	return slot == 2 and item == "sword"


func drop(slot: int, count: int = 1) -> void:
	calls += slot * count


func items(names: Array[String]) -> Array[String]:
	names.reverse()
	return names


func echo(value: Variant) -> Variant:
	return value


func packet(payload: Dictionary) -> Dictionary:
	return payload


func get_view() -> Variant:
	return view


func mutate() -> Variant:
	calls += 1
	return counter


func remove_helper() -> void:
	helper.free()


func writer_active() -> bool:
	return bridge.is_peer_active(writer)


func deliver(params: Dictionary, caller: Object) -> Dictionary:
	var previous := writer
	writer = caller
	calls += 1
	return { "args": params, "same": previous == caller, "real": caller == bridge.request_peer() }


func large(value: int) -> int:
	return value


func no_args() -> bool:
	return true


func fraction(value: float) -> float:
	return value / 2.0


func values(items: Array) -> Array:
	return items


func invalid() -> bool:
	for callback: Callable in [drop.bind(1), queue_free, unsupported]:
		if bridge.expose("Invalid", self, { "operations": { "bad": callback } }) != null:
			return false

	return true


func unsupported(_position: Vector3) -> void:
	pass


func labels(params: Dictionary, _caller: Object) -> Array[String]:
	return params.names
