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
		"saveDirectory": OS.get_user_data_dir(),
		"paused": bridge.get_tree().paused,
		"physicsTicksPerSecond": Engine.physics_ticks_per_second,
		"timeScale": Engine.time_scale,
		"currentScene": bridge.get_tree().current_scene,
		"displayServer": DisplayServer.get_name(),
	}
