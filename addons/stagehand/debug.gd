extends "bridge.gd"
## Add this script as an autoload to expose the full debugger during development.


func _ready() -> void:
	if not OS.is_debug_build():
		return

	app_name = ProjectSettings.get_setting("application/config/name")
	var result := enable(Features.AVAILABLE.keys())
	if result == OK:
		result = serve_client()
	if result == OK:
		result = start_local()

	if result != OK:
		push_error("Stagehand debugger: " + error_string(result))
		return

	print("STAGEHAND_READY http://localhost:", get_port())
