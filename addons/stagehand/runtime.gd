extends RefCounted

var bridge: Node


func _init(owner: Node) -> void:
	bridge = owner
	bridge.provide_tool(
		"runtime",
		self,
		{ "operations": { "info": runtime_info }, "observe": runtime_observation },
	)


func runtime_info(_params: Dictionary) -> Dictionary:
	return runtime_observation()


func runtime_observation() -> Dictionary:
	var version := Engine.get_version_info()
	var engine := { "name": "Godot" }

	for key: Variant in version:
		engine[str(key)] = version[key]

	return {
		"engine": engine,
		"save_directory": OS.get_user_data_dir(),
		"paused": bridge.get_tree().paused,
		"physics_ticks_per_second": Engine.physics_ticks_per_second,
		"time_scale": Engine.time_scale,
		"current_scene": bridge.get_tree().current_scene,
		"display_server": DisplayServer.get_name(),
	}
