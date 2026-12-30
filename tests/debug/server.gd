extends Node


func _ready() -> void:
	if not OS.is_debug_build():
		print("STAGEHAND_READY ", DebuggerBridge.get_port())
