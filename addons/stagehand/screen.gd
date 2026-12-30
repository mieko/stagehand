extends RefCounted

const Failure = preload("failure.gd")
const WebSocket = preload("websocket.gd")

const INLINE_CAPTURE_BYTES := 5 * 1024 * 1024
const CAPTURE_CHUNK_BYTES := 2 * 1024 * 1024
const MAX_CAPTURE_BYTES := 32 * 1024 * 1024

var bridge: Node
var _next_capture := 0
var _captures: Dictionary = { }


func _init(owner: Node) -> void:
	bridge = owner
	bridge.connection_closed.connect(_forget_capture)
	bridge.provide_tool(
		"screen",
		self,
		{
			"operations": {
				"viewports": viewports,
				"dimensions": dimensions,
				"capture": capture,
				"capture_chunk": capture_chunk,
			},
		},
	)


func viewports(_params: Dictionary) -> Variant:
	var result: Array = []
	var queue: Array[Node] = [bridge.get_tree().root]
	var visited := 0

	while not queue.is_empty() and result.size() < 100:
		visited += 1
		if visited > 10000:
			return bridge.fail(
				Failure.RESOURCE_LIMIT,
				"Viewport scan exceeds 10000 nodes; query a smaller subtree",
			)

		var node: Node = queue.pop_front()
		if node is Viewport:
			result.append(
				{
					"viewport": node,
					"path": str(node.get_path()),
					"size": node.get_visible_rect().size,
				}
			)

		queue.append_array(node.get_children())

	return result


func _viewport(params: Dictionary) -> Variant:
	var viewport: Variant = params.get("viewport", bridge.get_tree().root)

	return (
		viewport
		if viewport is Viewport
		else bridge.fail(Failure.INVALID_PARAMS, "Expected a Viewport reference")
	)


func dimensions(params: Dictionary) -> Variant:
	var viewport: Variant = _viewport(params)
	if viewport is Failure:
		return viewport

	return {
		"viewport": viewport,
		"logical_size": viewport.get_visible_rect().size,
		"texture_size": viewport.get_texture().get_size(),
		"render_frame": Engine.get_frames_drawn(),
	}


func capture(params: Dictionary) -> Variant:
	var viewport: Variant = _viewport(params)
	if viewport is Failure:
		return viewport

	if DisplayServer.get_name() == "headless":
		return bridge.fail(Failure.IMAGE_UNAVAILABLE, "No rendered viewport in a headless display")

	var image: Image = viewport.get_texture().get_image()
	if image == null or image.is_empty():
		return bridge.fail(Failure.IMAGE_UNAVAILABLE, "Viewport has no rendered image")

	var png := image.save_png_to_buffer()
	if png.is_empty():
		return bridge.fail(Failure.IMAGE_UNAVAILABLE, "Could not encode viewport")

	if png.size() > MAX_CAPTURE_BYTES:
		return bridge.fail(
			Failure.RESOURCE_LIMIT,
			"Encoded screenshot exceeds the 32 MiB capture limit",
		)

	_next_capture += 1
	var clock: Dictionary = bridge.clock()
	var result := {
		"viewport": viewport,
		"width": image.get_width(),
		"height": image.get_height(),
		"capture": "%s:capture:%d" % [clock.instance, _next_capture],
		"clock": clock,
		"mime": "image/png",
		"render_frame": Engine.get_frames_drawn(),
		"physics_tick": Engine.get_physics_frames(),
		"phase": "last_rendered_image",
	}

	if png.size() <= INLINE_CAPTURE_BYTES:
		result["base64"] = Marshalls.raw_to_base64(png)
	else:
		var peer: WebSocket = bridge.request_peer()
		if peer == null:
			return bridge.fail(Failure.INTERNAL_ERROR, "Screenshot requires a connection")

		_captures[peer] = { "id": result.capture, "png": png }
		result["byte_length"] = png.size()

	return result


func capture_chunk(params: Dictionary) -> Variant:
	var peer: WebSocket = bridge.request_peer()
	var capture: Dictionary = _captures.get(peer, { })
	if capture.is_empty() or capture.id != params.get("capture"):
		return bridge.fail(Failure.INVALID_PARAMS, "No matching screenshot on this connection")

	var png: PackedByteArray = capture.png
	var offset: Variant = params.get("offset")
	if not (
		(offset is int or offset is float) and offset >= 0
		and offset < png.size() and offset == floor(offset)
	):
		return bridge.fail(Failure.INVALID_PARAMS, "Invalid screenshot offset")

	var end := mini(int(offset) + CAPTURE_CHUNK_BYTES, png.size())
	var chunk := Marshalls.raw_to_base64(png.slice(int(offset), end))
	if end == png.size():
		_forget_capture(peer)

	return { "base64": chunk, "next_offset": end }


func _forget_capture(peer: WebSocket) -> void:
	_captures.erase(peer)
