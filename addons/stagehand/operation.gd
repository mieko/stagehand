extends RefCounted
## One explicitly published game operation. The handler convention is chosen
## locally. A public signature describes the wire arguments for either convention.

const Failure = preload("failure.gd")
const TYPES := {
	"variant": TYPE_NIL,
	"bool": TYPE_BOOL,
	"int": TYPE_INT,
	"float": TYPE_FLOAT,
	"string": TYPE_STRING,
	"dictionary": TYPE_DICTIONARY,
}


class Handler extends RefCounted:
	var callback: Callable


var _callback: Callable
var _handler: bool
var _parameters: Array
var _signed: bool


func prepare(source: Variant, info: Dictionary) -> String:
	_handler = source is Handler
	if not _handler and not source is Callable:
		return "Expected a callable or handler"

	_callback = source.callback if _handler else source
	if not _callback.is_valid():
		return "Expected a live callable"

	if _handler:
		if _callback.get_argument_count() != 2:
			return "A handler takes (params, caller)"

		if not info.has("signature"):
			return ""
	else:
		if info.has("signature"):
			return "Only a handler can declare its own signature"

		var signature := _reflect()
		if signature.is_empty():
			return "Expected a named GDScript method with supported types or an explicit handler"

		info["signature"] = signature

	if not _valid_signature(info.signature):
		return "Invalid operation signature"

	_signed = true
	_parameters = info.signature.parameters
	return ""


func _reflect() -> Dictionary:
	if _callback.is_custom() or _callback.get_object() == null:
		return { }

	var script: Script = _callback.get_object().get_script()
	if not script is GDScript:
		return { }

	for method: Dictionary in script.get_script_method_list():
		if method.name != _callback.get_method():
			continue

		var args: Array = method.args
		if method.flags & METHOD_FLAG_VARARG or args.size() != _callback.get_argument_count():
			return { }

		var parameters := []
		var required: int = args.size() - method.default_args.size()
		for i: int in args.size():
			var parameter := { "name": args[i].name, "type": _type(args[i]) }
			if parameter.type == null:
				return { }

			if i >= required:
				parameter["optional"] = true
			parameters.append(parameter)

		var result: Variant = _type(method.return)
		return { "parameters": parameters, "returns": result if result != null else "variant" }

	return { }


func _type(info: Dictionary) -> Variant:
	if info.type == TYPE_NIL:
		return "variant" if info.usage & PROPERTY_USAGE_NIL_IS_VARIANT else "void"

	if info.type == TYPE_ARRAY:
		var element: String = info.hint_string.to_lower()
		if element.is_empty():
			return { "array": "variant" }

		return { "array": element } if TYPES.has(element) else null

	if info.type == TYPE_DICTIONARY and not info.hint_string.is_empty():
		return null

	return TYPES.find_key(info.type)


func _supported(kind: Variant) -> bool:
	if kind is Dictionary:
		return kind.size() == 1 and TYPES.has(kind.get("array"))

	return TYPES.has(kind)


func _valid_signature(signature: Variant) -> bool:
	if not signature is Dictionary or not signature.get("parameters") is Array:
		return false

	var seen := { }
	var optional := false
	for parameter: Variant in signature.parameters:
		if not parameter is Dictionary or not parameter.get("name") is String:
			return false

		if (
			parameter.name.is_empty() or seen.has(parameter.name)
			or not _supported(parameter.get("type"))
		):
			return false

		seen[parameter.name] = true
		var omitted: Variant = parameter.get("optional", false)
		if not omitted is bool or (optional and not omitted):
			return false

		optional = omitted

	var result: Variant = signature.get("returns")
	return _supported(result) or (result is String and result == "void")


func invoke(params: Dictionary, peer: Object) -> Variant:
	if not _callback.is_valid():
		return Failure.new(Failure.UNKNOWN_HANDLE, "Operation target has retired")

	if not _signed:
		return _callback.call(params, peer)

	var args := []
	for parameter: Dictionary in _parameters:
		if not params.has(parameter.name):
			if parameter.get("optional", false):
				break

			return Failure.new(Failure.INVALID_PARAMS, "Missing argument " + parameter.name)

		var value: Variant = _argument(params[parameter.name], parameter.type)
		if value is Failure:
			return Failure.new(Failure.INVALID_PARAMS, "Invalid argument " + parameter.name)

		args.append(value)

	if args.size() != params.size():
		return Failure.new(
			Failure.INVALID_PARAMS,
			"Unexpected argument or omitted earlier argument",
		)

	if _handler:
		var named := { }
		for i: int in args.size():
			named[_parameters[i].name] = args[i]

		return _callback.call(named, peer)

	return _callback.callv(args)


func _argument(value: Variant, kind: Variant) -> Variant:
	if kind is Dictionary:
		if value is Array:
			if kind.array == "variant":
				return value

			var items := Array([], TYPES[kind.array], &"", null)
			for item: Variant in value:
				var converted: Variant = _argument(item, kind.array)
				if converted is Failure:
					return converted

				items.append(converted)

			return items
	elif kind == "variant" or typeof(value) == TYPES[kind]:
		return value
	elif kind == "int" and value is float:
		# Larger integers must use the tagged int64 representation.
		if absf(value) <= 9007199254740991.0 and value == floor(value):
			return int(value)
	elif kind == "float" and value is int:
		return float(value)

	return Failure.new(Failure.INVALID_PARAMS, "Wrong argument type")
