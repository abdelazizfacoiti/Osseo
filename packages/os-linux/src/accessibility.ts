import {
  classifyAppSensitivity,
  redactSensitiveText,
  type AccessibilityElementCandidate,
  type AccessibilityElementDetails,
  type AccessibilityFindElementResult,
  type AccessibilityFieldAtPointResult,
  type AccessibilityFocusElementResult,
  type AccessibilityInspectElementResult,
  type AccessibilityInvokeActionResult,
  type AccessibilitySetValueResult,
  type AccessibilityTreeNode,
  type AccessibilityTreeResult,
  type AccessibilityValueMetadata,
  type AppSensitivity,
  type DataSensitivity,
  type DesktopCapabilitySupport,
  type DesktopWindowBounds
} from "@osseo/core";
import { findCommandPath, type LinuxLookupContext } from "./dependencies.js";
import { pythonWorkerFor } from "./py-worker.js";
import { runSafeLinuxCommand } from "./shell.js";

export interface LinuxAccessibilityContext extends LinuxLookupContext {
  osseoDir?: string;
  runAccessibilityQuery?: (payload: Record<string, unknown>) => Promise<AccessibilityBackendResult>;
}

export interface LinuxAccessibilityTreeInput {
  appName?: string;
  windowId?: string;
  pid?: number;
  maxDepth?: number;
  maxNodes?: number;
  includeText?: boolean;
}

export interface LinuxAccessibilityFindElementInput {
  appName?: string;
  windowId?: string;
  pid?: number;
  query: string;
  role?: string;
  limit?: number;
}

export interface LinuxAccessibilityInspectElementInput {
  appName?: string;
  windowId?: string;
  pid?: number;
  elementId?: string;
  query?: string;
  role?: string;
}

export interface LinuxAccessibilityInvokeActionInput extends LinuxAccessibilityInspectElementInput {
  actionName: string;
  requireExactMatch?: boolean;
}

export interface LinuxAccessibilitySetValueInput extends LinuxAccessibilityInspectElementInput {
  value: string;
  dataSensitivity?: DataSensitivity;
}

export interface LinuxAccessibilityFocusElementInput extends LinuxAccessibilityInspectElementInput {}

interface SessionInfo {
  sessionType: "x11" | "wayland" | "unknown";
  displayAvailable: boolean;
}

interface RawAccessibilityNode {
  id: string;
  role: string;
  name?: string;
  text?: string;
  description?: string;
  bounds?: DesktopWindowBounds;
  sensitive?: boolean;
  hidden?: boolean;
  enabled?: boolean | null;
  active?: boolean;
  toolkit?: string;
  children?: RawAccessibilityNode[];
}

interface RawAccessibilityCandidate {
  id: string;
  role?: string | null;
  name?: string | null;
  text?: string | null;
  bounds?: DesktopWindowBounds;
  confidence: number;
  reason?: string | null;
  sensitive?: boolean;
  hidden?: boolean;
  enabled?: boolean | null;
}

interface RawAccessibilityValueMetadata {
  supportsText: boolean;
  supportsValue: boolean;
  editable: boolean;
  readOnly: boolean;
  textLength?: number;
  minimum?: number;
  maximum?: number;
  step?: number;
}

interface RawAccessibilityElement {
  id: string;
  role?: string | null;
  name?: string | null;
  description?: string | null;
  states?: string[];
  availableActions?: string[];
  bounds?: DesktopWindowBounds;
  valueMetadata?: RawAccessibilityValueMetadata | null;
  appName?: string | null;
  windowId?: string | null;
  windowTitle?: string | null;
  pid?: number;
  sensitive?: boolean;
  hidden?: boolean;
}

interface RawFieldAtPoint {
  found: boolean;
  role?: string | null;
  focused?: boolean;
  sensitive?: boolean;
  text?: string | null;
  length?: number | null;
}

type AccessibilityBackendResult =
  | {
      supported: false;
      backend: string;
      reason: string;
    }
  | {
      supported: true;
      backend: string;
      reason: string;
      root?: RawAccessibilityNode | null;
      nodeCount?: number;
      truncated?: boolean;
      redacted?: boolean;
      candidates?: RawAccessibilityCandidate[];
      matched?: boolean;
      ambiguous?: boolean;
      element?: RawAccessibilityElement;
      performed?: boolean;
      changed?: boolean;
      focused?: boolean;
      actionName?: string;
      fieldAtPoint?: RawFieldAtPoint;
    };

export interface LinuxTextAtPointInput {
  appName?: string;
  pid?: number;
  x: number;
  y: number;
}

/**
 * Reads the editable text field at a screen point through AT-SPI. The text is for the caller's
 * read-back check only; it must never be returned to an agent or logged. Sensitive and hidden
 * fields report found: true with no text.
 */
export async function readLinuxTextAtPoint(
  input: LinuxTextAtPointInput,
  context: LinuxAccessibilityContext = {}
): Promise<AccessibilityFieldAtPointResult> {
  const session = sessionInfo(context);

  if (!session.displayAvailable) {
    return { supported: false, backend: "unavailable", found: false, reason: "No Linux desktop display session is available." };
  }

  if (input.pid === undefined && input.appName === undefined) {
    return { supported: false, backend: "unavailable", found: false, reason: "The field needs an app to search." };
  }

  const result = await pythonAccessibilityResult(
    {
      mode: "text_at_point",
      ...(input.pid === undefined ? {} : { pid: input.pid }),
      ...(input.pid === undefined && input.appName !== undefined ? { appName: input.appName } : {}),
      x: Math.round(input.x),
      y: Math.round(input.y),
      maxDepth: 14,
      maxNodes: 800,
      includeText: true
    },
    context
  );

  if (!result.supported) {
    return { supported: false, backend: result.backend, found: false, reason: result.reason };
  }

  const field = result.fieldAtPoint;
  if (field === undefined || field.found !== true) {
    return { supported: true, backend: result.backend, found: false, reason: result.reason };
  }

  return {
    supported: true,
    backend: result.backend,
    found: true,
    reason: result.reason,
    ...(typeof field.role === "string" ? { role: field.role } : {}),
    focused: field.focused === true,
    sensitive: field.sensitive === true || field.role === "password text",
    ...(typeof field.text === "string" ? { text: field.text } : {}),
    ...(typeof field.length === "number" ? { length: field.length } : {})
  };
}

function sessionInfo(context: LinuxAccessibilityContext = {}): SessionInfo {
  const env = context.env ?? process.env;
  const raw = (env.XDG_SESSION_TYPE ?? "").trim().toLowerCase();

  if (raw === "x11") {
    return { sessionType: "x11", displayAvailable: Boolean(env.DISPLAY) };
  }

  if (raw === "wayland") {
    return { sessionType: "wayland", displayAvailable: Boolean(env.WAYLAND_DISPLAY) };
  }

  if (env.DISPLAY !== undefined && env.DISPLAY.length > 0) {
    return { sessionType: "x11", displayAvailable: true };
  }

  if (env.WAYLAND_DISPLAY !== undefined && env.WAYLAND_DISPLAY.length > 0) {
    return { sessionType: "wayland", displayAvailable: true };
  }

  return { sessionType: "unknown", displayAvailable: false };
}

const ACCESSIBILITY_SCRIPT = String.raw`
import json
import os
import sys

def emit(payload):
    sys.stdout.write(json.dumps(payload))

try:
    import pyatspi
except Exception:
    emit({
        "supported": False,
        "backend": "atspi",
        "reason": "Python pyatspi is unavailable."
    })
    raise SystemExit(0)

WINDOW_ROLES = {
    "frame",
    "window",
    "dialog",
    "file chooser",
    "alert",
    "page tab",
}

def normalize(value):
    return (value or "").strip().lower()

def clamp_text(value, limit=300):
    if value is None:
        return None
    value = str(value).strip()
    if len(value) > limit:
        return value[:limit] + "..."
    return value

def safe_name(node):
    try:
        return clamp_text(node.name)
    except Exception:
        return None

def safe_description(node):
    try:
        return clamp_text(node.description)
    except Exception:
        return None

def safe_pid(node):
    try:
        return node.get_process_id()
    except Exception:
        return None

def role_name(node):
    try:
        return normalize(node.getRoleName()) or "unknown"
    except Exception:
        return "unknown"

def state_flags(node):
    # AT-SPI has no password state: the role is what marks a password field. "hidden" is not derived from the
    # SHOWING state: toolkits set it unevenly, and see would drop controls that are on screen.
    return role_name(node) == "password text", False

def safe_text(node, include_text, sensitive, hidden):
    if not include_text or sensitive or hidden:
        return None

    try:
        text_iface = node.queryText()
        char_count = min(getattr(text_iface, "characterCount", 0), 200)
        if char_count <= 0:
            return None
        return clamp_text(text_iface.getText(0, char_count))
    except Exception:
        return None

def safe_bounds(node):
    try:
        component = node.queryComponent()
        extents = component.getExtents(pyatspi.XY_SCREEN)
        return {
            "x": int(extents.x),
            "y": int(extents.y),
            "width": int(extents.width),
            "height": int(extents.height)
        }
    except Exception:
        return None

def safe_states(node):
    states = []
    try:
        state_set = node.getState()
        for state in state_set.getStates():
            try:
                states.append(normalize(str(state)))
            except Exception:
                continue
    except Exception:
        return []
    unique = []
    for state in states:
        if state and state not in unique:
            unique.append(state)
    return unique[:20]

def safe_enabled(node):
    try:
        state_set = node.getState()
        # GTK 4 reports SENSITIVE without ENABLED, so either one means the control can be used.
        flags = [flag for flag in (getattr(pyatspi, "STATE_ENABLED", None), getattr(pyatspi, "STATE_SENSITIVE", None)) if flag is not None]
        if not flags:
            return None
        return any(state_set.contains(flag) for flag in flags)
    except Exception:
        return None

def safe_actions(node):
    actions = []
    try:
        action_iface = node.queryAction()
        for index in range(min(getattr(action_iface, "nActions", 0), 20)):
            try:
                action_name = normalize(action_iface.getName(index))
                if action_name:
                    actions.append(action_name)
            except Exception:
                continue
    except Exception:
        return []
    return actions

def safe_value_metadata(node, sensitive, hidden):
    supports_text = False
    supports_value = False
    editable = False
    text_length = None
    minimum = None
    maximum = None
    step = None

    try:
        text_iface = node.queryText()
        supports_text = True
        if not sensitive and not hidden:
            try:
                text_length = int(min(getattr(text_iface, "characterCount", 0), 10000))
            except Exception:
                text_length = None
    except Exception:
        pass

    try:
        node.queryEditableText()
        editable = True
    except Exception:
        pass

    try:
        value_iface = node.queryValue()
        supports_value = True
        try:
            minimum = float(value_iface.minimumValue)
        except Exception:
            minimum = None
        try:
            maximum = float(value_iface.maximumValue)
        except Exception:
            maximum = None
        try:
            step = float(value_iface.minimumIncrement)
        except Exception:
            step = None
    except Exception:
        pass

    if not supports_text and not supports_value and not editable:
        return None

    payload = {
        "supportsText": supports_text,
        "supportsValue": supports_value,
        "editable": editable,
        "readOnly": not editable and not supports_value,
    }

    if text_length is not None and not sensitive and not hidden:
        payload["textLength"] = text_length
    if minimum is not None and not sensitive and not hidden:
        payload["minimum"] = minimum
    if maximum is not None and not sensitive and not hidden:
        payload["maximum"] = maximum
    if step is not None and not sensitive and not hidden:
        payload["step"] = step

    return payload

def matches_app(app_node, app_name, pid):
    if app_name is None and pid is None:
        return True

    # Ask for the pid first and skip the name when it matches. A hung app answers its name
    # slowly (seconds), which would stall every lookup on the desktop.
    if pid is not None and safe_pid(app_node) == pid:
        return True

    if app_name is not None:
        return normalize(safe_name(app_node)) == normalize(app_name)

    return False

def candidate_confidence(query_match, role_match, exact_match):
    if exact_match and role_match:
        return 1.0
    if exact_match:
        return 0.95
    if query_match and role_match:
        return 0.9
    if query_match:
        return 0.82
    if role_match:
        return 0.7
    return 0.0

def build_element(node, node_id, app_name, window_title, pid, sensitive, hidden):
    return {
        "id": node_id,
        "role": role_name(node),
        "name": safe_name(node),
        "description": None if sensitive or hidden else safe_description(node),
        "states": safe_states(node),
        "availableActions": safe_actions(node),
        "bounds": safe_bounds(node),
        "valueMetadata": safe_value_metadata(node, sensitive, hidden),
        "appName": app_name,
        "windowTitle": window_title,
        "pid": pid,
        "sensitive": sensitive,
        "hidden": hidden,
    }

input_data = json.loads(sys.argv[1])
mode = input_data.get("mode", "tree")
app_name_filter = input_data.get("appName")
window_id_filter = input_data.get("windowId")
pid_filter = input_data.get("pid")
element_id_filter = input_data.get("elementId")
target_path = element_id_filter.split(":", 1)[1] if isinstance(element_id_filter, str) and ":" in element_id_filter else None

def on_target_path(parts):
    walked = "/".join(parts)
    return target_path == walked or target_path.startswith(walked + "/")
query = normalize(input_data.get("query"))
role_hint = normalize(input_data.get("role"))
action_name = normalize(input_data.get("actionName"))
require_exact = bool(input_data.get("requireExactMatch", False))
value_input = input_data.get("value")
max_depth = int(input_data.get("maxDepth", 3))
max_nodes = int(input_data.get("maxNodes", 200))
include_text = bool(input_data.get("includeText", True))
limit = int(input_data.get("limit", 10))

desktop = pyatspi.Registry.getDesktop(0)
roots = []

for index in range(desktop.childCount):
    try:
        app = desktop.getChildAtIndex(index)
    except Exception:
        continue

    if matches_app(app, app_name_filter, pid_filter):
        roots.append((index, app))

if not roots:
    if mode == "tree":
        emit({
            "supported": True,
            "backend": "atspi",
            "reason": "No matching accessibility root was found.",
            "root": None,
            "nodeCount": 0,
            "truncated": False,
            "redacted": False
        })
    elif mode == "find":
        emit({
            "supported": True,
            "backend": "atspi",
            "reason": "No matching accessibility root was found.",
            "candidates": []
        })
    else:
        emit({
            "supported": True,
            "backend": "atspi",
            "matched": False,
            "ambiguous": False,
            "reason": "No matching accessibility root was found.",
            "redacted": False
        })
    raise SystemExit(0)

if mode == "text_at_point":
    # Read-only. The editable text field whose bounds contain (x, y) inside the scoped app. It is
    # what desktop.set_field checks before and after typing, so a stale focused field elsewhere
    # can never be mistaken for the one that was clicked. Sensitive and hidden fields never
    # return their text.
    EDITABLE_ROLES = {"text", "password text", "editable text", "entry", "search bar", "spin button"}
    point_x = int(input_data.get("x", 0))
    point_y = int(input_data.get("y", 0))
    scan_budget = {"left": max(400, max_nodes)}
    best = {"node": None, "area": None}

    def scan_point(node, depth):
        if scan_budget["left"] <= 0 or depth > max_depth:
            return
        scan_budget["left"] -= 1
        bounds = safe_bounds(node)
        inside = bounds is not None and bounds["width"] > 0 and bounds["height"] > 0 and bounds["x"] <= point_x < bounds["x"] + bounds["width"] and bounds["y"] <= point_y < bounds["y"] + bounds["height"]
        if inside and role_name(node) in EDITABLE_ROLES:
            area = bounds["width"] * bounds["height"]
            if best["area"] is None or area <= best["area"]:
                best["node"] = node
                best["area"] = area
        if bounds is not None and not inside:
            return
        try:
            child_count = min(node.childCount, 200)
        except Exception:
            child_count = 0
        for child_index in range(child_count):
            try:
                child = node.getChildAtIndex(child_index)
            except Exception:
                continue
            scan_point(child, depth + 1)

    for _root_index, root in roots:
        scan_point(root, 0)

    field_node = best["node"]
    if field_node is None:
        emit({
            "supported": True,
            "backend": "atspi",
            "reason": "No editable text field is exposed through AT-SPI at that point.",
            "fieldAtPoint": {"found": False}
        })
        raise SystemExit(0)

    field_sensitive, field_hidden = state_flags(field_node)
    field_role = role_name(field_node)
    # Some toolkits do not set the PASSWORD_TEXT state; the role alone is enough to treat it as secret.
    if field_role == "password text":
        field_sensitive = True
    try:
        field_focused = bool(field_node.getState().contains(pyatspi.STATE_FOCUSED))
    except Exception:
        field_focused = False
    field_text = None
    field_length = None
    if not field_sensitive and not field_hidden:
        try:
            text_iface = field_node.queryText()
            field_length = int(text_iface.characterCount)
            field_text = text_iface.getText(0, min(field_length, 20000))
        except Exception:
            field_text = None
    emit({
        "supported": True,
        "backend": "atspi",
        "reason": "Read the editable text field at that point through AT-SPI.",
        "fieldAtPoint": {
            "found": True,
            "role": field_role,
            "focused": field_focused,
            "sensitive": field_sensitive or field_hidden,
            "text": field_text,
            "length": field_length
        }
    })
    raise SystemExit(0)

node_count = 0
truncated = False
redacted = False
candidates = []
matches = []
window_id_warning = "AT-SPI windowId correlation is unavailable with the current safe backend." if window_id_filter else None

def visit(node, depth, root_index, path_parts, app_name_ctx, window_title_ctx):
    global node_count, truncated, redacted
    if node_count >= max_nodes:
        truncated = True
        return None

    node_count += 1
    sensitive, hidden = state_flags(node)
    role = role_name(node)
    name = safe_name(node)
    description = safe_description(node)
    text = safe_text(node, include_text, sensitive, hidden)
    bounds = safe_bounds(node)
    pid = safe_pid(node)
    node_id = f"{pid or root_index}:{'/'.join(path_parts)}"
    current_window_title = window_title_ctx

    if role in WINDOW_ROLES and name:
        current_window_title = name

    if sensitive or hidden:
        redacted = True

    query_match = False
    exact_match = False
    role_match = role_hint == role if role_hint else True
    if query:
      haystacks = [normalize(name), normalize(description), normalize(text)]
      query_match = any(query in haystack for haystack in haystacks if haystack)
      exact_match = any(query == haystack for haystack in haystacks if haystack)

    matched = False
    if element_id_filter is not None:
        matched = node_id == element_id_filter
    elif query:
        if require_exact:
            matched = exact_match and role_match
        else:
            matched = role_match and query_match
    elif role_hint:
        matched = role_match

    if matched and mode in {"inspect", "invoke_action", "set_value", "focus_element"}:
        matches.append({
            "node": node,
            "element": build_element(node, node_id, app_name_ctx, current_window_title, pid, sensitive, hidden),
            "confidence": candidate_confidence(query_match, role_match, exact_match)
        })

    if mode == "find":
        if (query and query_match) or (role_hint and role_match):
            candidates.append({
                "id": node_id,
                "role": role,
                "name": name,
                "text": None if sensitive or hidden else text,
                "bounds": bounds,
                "confidence": candidate_confidence(query_match, role_match, exact_match),
                "reason": "Matched accessibility query." if query else "Matched accessibility role.",
                "enabled": safe_enabled(node),
                "sensitive": sensitive,
                "hidden": hidden
            })

    children = []
    if depth < max_depth:
        try:
            child_count = node.childCount
        except Exception:
            child_count = 0

        for child_index in range(child_count):
            # An element id is the path of child indices: only the branch leading to it is walked (a whole GTK 4
            # app took most of a second per press).
            if target_path is not None and not on_target_path(path_parts + [str(child_index)]):
                continue
            try:
                child = node.getChildAtIndex(child_index)
            except Exception:
                continue

            child_node = visit(
                child,
                depth + 1,
                root_index,
                path_parts + [str(child_index)],
                app_name_ctx,
                current_window_title
            )
            if child_node is not None:
                children.append(child_node)
    else:
        try:
            if node.childCount > 0:
                truncated = True
        except Exception:
            pass

    if mode == "find" or mode in {"inspect", "invoke_action", "set_value", "focus_element"}:
        return None

    result = {
        "id": node_id,
        "role": role,
        "name": name,
        "text": None if sensitive or hidden else text,
        "description": None if sensitive or hidden else description,
        "bounds": bounds,
        "enabled": safe_enabled(node),
        "sensitive": sensitive,
        "hidden": hidden
    }
    # A window says whether it is the focused one, and the app names its toolkit: GTK 4 reports positions relative
    # to its window even when asked for screen positions, and the caller corrects them with the window's origin.
    if role in ("frame", "window", "dialog", "alert", "file chooser"):
        try:
            result["active"] = bool(node.getState().contains(pyatspi.STATE_ACTIVE))
        except Exception:
            pass
    if role == "application":
        try:
            result["toolkit"] = f"{node.toolkitName or ''} {node.toolkitVersion or ''}".strip()[:40]
        except Exception:
            pass

    if children:
        result["children"] = children

    return result

def cached_tree(root_index, root):
    """
    GTK 4 answers one AT-SPI call in ~10 ms, and a node-by-node walk made ~10 calls per node (gnome-calculator: 0.9 s).
    Its Cache interface returns every node's role, name, states and place in one call (~30 ms); only positions and
    text are then asked per node. The result matches the walk's: same ids, roles, names and flags. None means
    "walk instead" (another toolkit, no cache, anything unexpected).
    """
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi, Gio, GLib
    try:
        toolkit = f"{root.toolkitName or ''} {root.toolkitVersion or ''}".strip()
    except Exception:
        return None
    if not toolkit.upper().startswith("GTK 4"):
        return None
    address = os.environ.get("AT_SPI_BUS_ADDRESS")
    if not address:
        # A normal login has no variable: the session bus's org.a11y.Bus gives the address, as it does to every app.
        try:
            session = Gio.bus_get_sync(Gio.BusType.SESSION, None)
            address = session.call_sync("org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus", "GetAddress", None, None, 0, 1000, None).unpack()[0]
        except Exception:
            address = None
    pid = safe_pid(root)
    if not address or pid is None:
        return None
    conn = Gio.DBusConnection.new_for_address_sync(address, Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, None, None)
    def call(bus, path, iface, method, args=None, timeout=1500):
        return conn.call_sync(bus, path, iface, method, args, None, 0, timeout, None).unpack()
    bus = None
    for name in call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "ListNames")[0]:
        if not name.startswith(":"):
            continue
        try:
            if call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetConnectionUnixProcessID", GLib.Variant("(s)", (name,)), 500)[0] == pid:
                bus = name
                break
        except Exception:
            continue
    if bus is None:
        return None

    def load_items(items):
        nodes = {}
        children = {}
        for item in items:
            ref, _app, parent, index, child_count, interfaces, name, role, description, states = item
            path = ref[1]
            bits = (int(states[1]) << 32) | int(states[0]) if len(states) >= 2 else 0
            nodes[path] = {"index": int(index), "count": int(child_count), "interfaces": interfaces, "name": name, "role": int(role), "description": description, "bits": bits}
            children.setdefault(parent[1], []).append(path)
        return nodes, children
    root_path = "/org/a11y/atspi/accessible/root"

    def run_batch(requests):
        """Sends (path, interface, method, args, store) calls together and waits for all of them (2 s at most)."""
        pending = {"n": 0}
        loop = GLib.MainLoop()
        def done(store, key):
            def finish(source, result):
                try:
                    value = source.call_finish(result).unpack()[0]
                    if store is not None:
                        store[key] = value
                except Exception:
                    pass
                pending["n"] -= 1
                if pending["n"] == 0:
                    loop.quit()
            return finish
        for path, iface, method, args, store in requests:
            pending["n"] += 1
            conn.call(bus, path, iface, method, args, None, 0, 1500, None, done(store, path))
        if pending["n"] > 0:
            GLib.timeout_add(2000, loop.quit)
            loop.run()

    # GTK 4 fills its cache as objects are first asked for: a fresh app, or a menu never opened, lists only part of
    # the tree. Asking an incomplete node for its children creates them; a round per level makes the cache whole, or the
    # tree is walked instead.
    # One round fills about one level of the tree; a GTK 4 window is rarely deeper than 16 (calculator: 9).
    for _round in range(16):
        nodes, children = load_items(call(bus, "/org/a11y/atspi/cache", "org.a11y.atspi.Cache", "GetItems", None, 2000)[0])
        missing = [path for path, info in nodes.items() if path != root_path and len(children.get(path, [])) < info["count"]]
        if not missing:
            break
        run_batch([(path, "org.a11y.atspi.Accessible", "GetChildren", None, None) for path in missing[:400]])
    else:
        return None
    if root_path not in children or len(nodes) > 3000:
        return None
    # Positions and text, asked for every node at once (in flight together) instead of one call after another.
    extents = {}
    texts = {}
    requests = []
    for path, info in nodes.items():
        if "org.a11y.atspi.Component" in info["interfaces"]:
            requests.append((path, "org.a11y.atspi.Component", "GetExtents", GLib.Variant("(u)", (0,)), extents))
        if include_text and "org.a11y.atspi.Text" in info["interfaces"]:
            requests.append((path, "org.a11y.atspi.Text", "GetText", GLib.Variant("(ii)", (0, 200)), texts))
    run_batch(requests)
    has = lambda bits, state: bool(bits & (1 << int(state)))
    count = {"n": 0, "truncated": False}

    def build(path, depth, parts):
        if count["n"] >= max_nodes:
            count["truncated"] = True
            return None
        count["n"] += 1
        info = nodes[path]
        role = normalize(Atspi.role_get_name(info["role"])) or "unknown"
        secret = role == "password text"
        result = {
            "id": f"{pid}:{'/'.join(parts)}",
            "role": role,
            "name": clamp_text(info["name"]),
            "text": None,
            "description": None if secret else clamp_text(info["description"]),
            "bounds": None,
            "enabled": has(info["bits"], Atspi.StateType.ENABLED) or has(info["bits"], Atspi.StateType.SENSITIVE),
            "sensitive": secret,
            "hidden": False
        }
        if path in extents:
            x, y, width, height = extents[path]
            result["bounds"] = {"x": int(x), "y": int(y), "width": int(width), "height": int(height)}
        if not secret and path in texts and texts[path]:
            result["text"] = clamp_text(texts[path])
        if role in ("frame", "window", "dialog", "alert", "file chooser"):
            result["active"] = has(info["bits"], Atspi.StateType.ACTIVE)
        kids = []
        if depth < max_depth:
            for child in sorted(children.get(path, []), key=lambda item: nodes[item]["index"]):
                built = build(child, depth + 1, parts + [str(nodes[child]["index"])])
                if built is not None:
                    kids.append(built)
        elif children.get(path):
            count["truncated"] = True
        if kids:
            result["children"] = kids
        return result

    top = []
    for child in sorted(children[root_path], key=lambda item: nodes[item]["index"]):
        if child not in nodes:
            continue
        built = build(child, 1, [str(root_index), str(nodes[child]["index"])])
        if built is not None:
            top.append(built)
    count["n"] += 1
    app_node = {"id": f"{pid}:{root_index}", "role": "application", "name": safe_name(root), "text": None, "description": safe_description(root), "bounds": None, "enabled": safe_enabled(root), "sensitive": False, "hidden": False, "toolkit": toolkit[:40]}
    if top:
        app_node["children"] = top
    return app_node, count["n"], count["truncated"]

if mode == "tree" and len(roots) == 1 and os.environ.get("OSSEO_NO_ATSPI_CACHE") != "1":
    try:
        cached = cached_tree(*roots[0])
    except Exception:
        cached = None
    if cached is not None:
        emit({
            "supported": True,
            "backend": "atspi",
            "reason": "Read accessibility data through AT-SPI.",
            "root": cached[0],
            "nodeCount": cached[1],
            "truncated": cached[2],
            "redacted": False
        })
        raise SystemExit(0)

if mode == "tree":
    root_index, root = roots[0]
    root_node = visit(root, 0, root_index, [str(root_index)], safe_name(root) or app_name_filter, None)
    emit({
        "supported": True,
        "backend": "atspi",
        "reason": "Read accessibility data through AT-SPI.",
        "root": root_node,
        "nodeCount": node_count,
        "truncated": truncated,
        "redacted": redacted
    })
    raise SystemExit(0)

for root_index, root in roots:
    app_name_ctx = safe_name(root) or app_name_filter
    visit(root, 0, root_index, [str(root_index)], app_name_ctx, None)
    if mode == "find" and len(candidates) >= limit:
        break
    if mode in {"inspect", "invoke_action", "set_value", "focus_element"} and len(matches) > 1:
        break
    if node_count >= max_nodes:
        break

if mode == "find":
    emit({
        "supported": True,
        "backend": "atspi",
        "reason": "Found accessibility element candidates through AT-SPI.",
        "candidates": candidates[:limit]
    })
    raise SystemExit(0)

if len(matches) == 0:
    emit({
        "supported": True,
        "backend": "atspi",
        "matched": False,
        "ambiguous": False,
        "redacted": redacted,
        "reason": window_id_warning or "No accessibility element matched the requested identity."
    })
    raise SystemExit(0)

if len(matches) > 1:
    emit({
        "supported": True,
        "backend": "atspi",
        "matched": False,
        "ambiguous": True,
        "redacted": redacted,
        "reason": "The requested accessibility target matched multiple elements."
    })
    raise SystemExit(0)

match = matches[0]
node = match["node"]
element = match["element"]

if mode == "inspect":
    emit({
        "supported": True,
        "backend": "atspi",
        "matched": True,
        "ambiguous": False,
        "redacted": redacted,
        "reason": window_id_warning or "Resolved one accessibility element through AT-SPI.",
        "element": element
    })
    raise SystemExit(0)

if element.get("hidden") or element.get("sensitive"):
    emit({
        "supported": True,
        "backend": "atspi",
        "matched": True,
        "ambiguous": False,
        "redacted": True,
        "performed": False,
        "changed": False,
        "focused": False,
        "reason": "Sensitive or hidden accessibility targets cannot be changed.",
        "element": element,
        "actionName": action_name if action_name else None
    })
    raise SystemExit(0)

if mode == "invoke_action":
    try:
        action_iface = node.queryAction()
    except Exception:
        emit({
            "supported": True,
            "backend": "atspi",
            "matched": True,
            "ambiguous": False,
            "performed": False,
            "redacted": redacted,
            "reason": "The resolved element does not expose AT-SPI actions.",
            "element": element,
            "actionName": action_name
        })
        raise SystemExit(0)

    action_index = None
    for index in range(getattr(action_iface, "nActions", 0)):
        try:
            if normalize(action_iface.getName(index)) == action_name:
                action_index = index
                break
        except Exception:
            continue

    if action_index is None:
        emit({
            "supported": True,
            "backend": "atspi",
            "matched": True,
            "ambiguous": False,
            "performed": False,
            "redacted": redacted,
            "reason": "The resolved element does not support the requested action.",
            "element": element,
            "actionName": action_name
        })
        raise SystemExit(0)

    try:
        performed = bool(action_iface.doAction(action_index))
    except Exception:
        performed = False

    emit({
        "supported": True,
        "backend": "atspi",
        "matched": True,
        "ambiguous": False,
        "performed": performed,
        "redacted": redacted,
        "reason": "Invoked the requested accessibility action." if performed else "The accessibility action did not complete successfully.",
        "element": element,
        "actionName": action_name
    })
    raise SystemExit(0)

if mode == "set_value":
    changed = False
    reason = "The resolved element does not expose a settable accessibility value."

    try:
        editable_text = node.queryEditableText()
        editable_text.setTextContents(str(value_input))
        changed = True
        reason = "Set the accessibility text value."
    except Exception:
        try:
            value_iface = node.queryValue()
            numeric_value = float(value_input)
            try:
                changed = bool(value_iface.setCurrentValue(numeric_value))
            except Exception:
                try:
                    value_iface.currentValue = numeric_value
                    changed = True
                except Exception:
                    changed = False
            reason = "Set the accessibility numeric value." if changed else "The accessibility value backend did not complete successfully."
        except Exception:
            changed = False

    emit({
        "supported": True,
        "backend": "atspi",
        "matched": True,
        "ambiguous": False,
        "changed": changed,
        "redacted": True,
        "reason": reason,
        "element": element
    })
    raise SystemExit(0)

if mode == "focus_element":
    focused = False
    reason = "The resolved element cannot be focused through AT-SPI."

    try:
        component = node.queryComponent()
        focused = bool(component.grabFocus())
        reason = "Focused the accessibility element." if focused else "The accessibility focus backend did not complete successfully."
    except Exception:
        focused = False

    emit({
        "supported": True,
        "backend": "atspi",
        "matched": True,
        "ambiguous": False,
        "focused": focused,
        "redacted": redacted,
        "reason": reason,
        "element": element
    })
    raise SystemExit(0)
`;

function support(backend: string, reason: string): DesktopCapabilitySupport {
  return {
    supported: true,
    backend,
    reason
  };
}

function unsupported(backend: string, reason: string): DesktopCapabilitySupport {
  return {
    supported: false,
    backend,
    reason
  };
}

async function runAccessibilityCommand(
  command: string,
  args: string[],
  context: LinuxAccessibilityContext = {}
): Promise<Awaited<ReturnType<typeof runSafeLinuxCommand>>> {
  const input: {
    command: string;
    args: string[];
    timeoutMs: number;
    maxOutputBytes: number;
    cwd?: string;
  } = {
    command,
    args,
    timeoutMs: 10_000,
    maxOutputBytes: 512 * 1024
  };

  if (context.osseoDir !== undefined) {
    input.cwd = context.osseoDir;
  }

  return runSafeLinuxCommand(input);
}

function truncateString(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function normalizeAccessibilityString(value: unknown, limit = 300): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  const redacted = redactSensitiveText(String(value)).trim();
  return redacted.length > 0 ? truncateString(redacted, limit) : undefined;
}

function normalizeAccessibilityStringOrFallback(value: unknown, fallback: string, limit = 300): string {
  return normalizeAccessibilityString(value, limit) ?? fallback;
}

function redactNode(node: RawAccessibilityNode | null | undefined): AccessibilityTreeNode | undefined {
  if (node === undefined || node === null) {
    return undefined;
  }

  const result: AccessibilityTreeNode = {
    id: node.id,
    role: node.role
  };

  const name = normalizeAccessibilityString(node.name);
  const description = normalizeAccessibilityString(node.description);
  const text = node.sensitive || node.hidden ? undefined : normalizeAccessibilityString(node.text, 200);

  if (name !== undefined) {
    result.name = name;
  }

  if (description !== undefined) {
    result.description = description;
  }

  if (text !== undefined) {
    result.text = text;
  }

  if (node.bounds !== undefined) {
    result.bounds = node.bounds;
  }

  if (typeof node.enabled === "boolean") {
    result.enabled = node.enabled;
  }

  if (node.sensitive === true) {
    result.sensitive = true;
  }

  if (node.hidden === true) {
    result.hidden = true;
  }

  if (typeof node.active === "boolean") {
    result.active = node.active;
  }

  if (typeof node.toolkit === "string" && node.toolkit !== "") {
    result.toolkit = node.toolkit;
  }

  if (node.children !== undefined && node.children.length > 0) {
    result.children = node.children
      .map((child) => redactNode(child))
      .filter((child): child is AccessibilityTreeNode => child !== undefined);
  }

  return result;
}

function redactCandidate(candidate: RawAccessibilityCandidate): AccessibilityElementCandidate {
  const result: AccessibilityElementCandidate = {
    id: candidate.id,
    role: normalizeAccessibilityStringOrFallback(candidate.role, "unknown", 100),
    confidence: candidate.confidence,
    reason: normalizeAccessibilityStringOrFallback(candidate.reason, "Matched accessibility query.", 200)
  };
  const name = normalizeAccessibilityString(candidate.name);
  const text = candidate.sensitive || candidate.hidden ? undefined : normalizeAccessibilityString(candidate.text, 200);

  if (name !== undefined) {
    result.name = name;
  }

  if (text !== undefined) {
    result.text = text;
  }

  if (candidate.bounds !== undefined) {
    result.bounds = candidate.bounds;
  }

  if (typeof candidate.enabled === "boolean") {
    result.enabled = candidate.enabled;
  }

  return result;
}

function classifyElementSensitivity(element: RawAccessibilityElement): DataSensitivity {
  if (element.hidden === true || element.sensitive === true) {
    return "secret";
  }

  if (element.valueMetadata !== undefined) {
    return "low";
  }

  return "none";
}

function redactValueMetadata(
  valueMetadata: RawAccessibilityValueMetadata | null | undefined,
  dataSensitivity: DataSensitivity
): AccessibilityValueMetadata | undefined {
  if (valueMetadata === undefined || valueMetadata === null) {
    return undefined;
  }

  const result: AccessibilityValueMetadata = {
    supportsText: valueMetadata.supportsText,
    supportsValue: valueMetadata.supportsValue,
    editable: valueMetadata.editable,
    readOnly: valueMetadata.readOnly
  };

  if (dataSensitivity !== "secret") {
    if (valueMetadata.textLength !== undefined) {
      result.textLength = valueMetadata.textLength;
    }

    if (valueMetadata.minimum !== undefined) {
      result.minimum = valueMetadata.minimum;
    }

    if (valueMetadata.maximum !== undefined) {
      result.maximum = valueMetadata.maximum;
    }

    if (valueMetadata.step !== undefined) {
      result.step = valueMetadata.step;
    }
  }

  return result;
}

function redactElement(element: RawAccessibilityElement | undefined): AccessibilityElementDetails | undefined {
  if (element === undefined) {
    return undefined;
  }

  const dataSensitivity = classifyElementSensitivity(element);
  const result: AccessibilityElementDetails = {
    elementId: element.id,
    role: normalizeAccessibilityStringOrFallback(element.role, "unknown", 100),
    states: (element.states ?? []).map((state) => truncateString(state, 100)).slice(0, 20),
    availableActions: (element.availableActions ?? []).map((action) => truncateString(action, 100)).slice(0, 20),
    dataSensitivity
  };

  const name = normalizeAccessibilityString(element.name);
  const description = dataSensitivity === "secret" ? undefined : normalizeAccessibilityString(element.description);
  const appName = normalizeAccessibilityString(element.appName, 120);
  const windowId = normalizeAccessibilityString(element.windowId, 120);
  const windowTitle = normalizeAccessibilityString(element.windowTitle, 160);

  if (name !== undefined) {
    result.name = name;
  }

  if (description !== undefined) {
    result.description = description;
  }

  if (element.bounds !== undefined) {
    result.bounds = element.bounds;
  }

  const valueMetadata = redactValueMetadata(element.valueMetadata, dataSensitivity);

  if (valueMetadata !== undefined) {
    result.valueMetadata = valueMetadata;
  }

  if (appName !== undefined) {
    result.appName = appName;
    const appSensitivity: AppSensitivity = classifyAppSensitivity({ appName });
    result.appSensitivity = appSensitivity;
  }

  if (windowId !== undefined) {
    result.windowId = windowId;
  }

  if (windowTitle !== undefined) {
    result.windowTitle = windowTitle;
  }

  if (element.pid !== undefined) {
    result.pid = element.pid;
  }

  if (element.hidden === true) {
    result.hidden = true;
  }

  return result;
}

async function pythonAccessibilityResult(
  payload: Record<string, unknown>,
  context: LinuxAccessibilityContext = {}
): Promise<AccessibilityBackendResult> {
  if (context.runAccessibilityQuery !== undefined) {
    return context.runAccessibilityQuery(payload);
  }

  const pythonPath = await findCommandPath("python3", context);

  if (pythonPath === undefined) {
    return {
      supported: false,
      backend: "unavailable",
      reason: "Python 3 is unavailable, so the AT-SPI accessibility backend cannot be used."
    };
  }

  // The long-lived worker saves the ~80 ms of starting Python and importing the accessibility library on every call.
  // It declines (undefined) when it cannot run; the per-call process below then does the work as before.
  const worker = process.env.OSSEO_NO_PY_WORKER === "1" ? undefined : pythonWorkerFor(pythonPath, context.osseoDir, context.env ?? process.env);
  const fast = worker === undefined || worker.disabled ? undefined : await worker.run(ACCESSIBILITY_SCRIPT, [JSON.stringify(payload)], 10_000);
  const result = fast ?? await runAccessibilityCommand(pythonPath, ["-c", ACCESSIBILITY_SCRIPT, JSON.stringify(payload)], context);

  if (result.exitCode !== 0) {
    return {
      supported: false,
      backend: "atspi",
      reason: "The AT-SPI accessibility backend did not complete successfully."
    };
  }

  try {
    return JSON.parse(result.stdout) as AccessibilityBackendResult;
  } catch {
    return {
      supported: false,
      backend: "atspi",
      reason: "The accessibility backend returned invalid data."
    };
  }
}

export async function detectLinuxAccessibilitySupport(
  context: LinuxAccessibilityContext = {}
): Promise<DesktopCapabilitySupport> {
  const session = sessionInfo(context);

  if (!session.displayAvailable) {
    return unsupported("unavailable", "No Linux desktop display session is available.");
  }

  const result = await pythonAccessibilityResult({ mode: "tree", maxDepth: 0, maxNodes: 1, includeText: false }, context);

  if (!result.supported) {
    return unsupported(result.backend, result.reason);
  }

  return support("atspi", "AT-SPI accessibility data is available.");
}

export async function getLinuxAccessibilityTree(
  input: LinuxAccessibilityTreeInput,
  context: LinuxAccessibilityContext = {}
): Promise<AccessibilityTreeResult> {
  const session = sessionInfo(context);

  if (!session.displayAvailable) {
    return {
      supported: false,
      backend: "unavailable",
      nodeCount: 0,
      truncated: false,
      redacted: false,
      reason: "No Linux desktop display session is available."
    };
  }

  const result = await pythonAccessibilityResult(
    {
      mode: "tree",
      ...(input.appName === undefined ? {} : { appName: input.appName }),
      ...(input.windowId === undefined ? {} : { windowId: input.windowId }),
      ...(input.pid === undefined ? {} : { pid: input.pid }),
      // GTK 4 apps nest controls deeply (gnome-calculator's buttons sit 11 levels down); maxNodes bounds the work.
      maxDepth: Math.min(Math.max(input.maxDepth ?? 3, 1), 30),
      maxNodes: Math.min(Math.max(input.maxNodes ?? 200, 1), 1000),
      includeText: input.includeText ?? true
    },
    context
  );

  if (!result.supported) {
    return {
      supported: false,
      backend: result.backend,
      nodeCount: 0,
      truncated: false,
      redacted: false,
      reason: result.reason
    };
  }

  const tree: AccessibilityTreeResult = {
    supported: true,
    backend: result.backend,
    nodeCount: result.nodeCount ?? 0,
    truncated: result.truncated ?? false,
    redacted: result.redacted ?? false,
    reason: result.reason
  };

  const root = redactNode(result.root);

  if (root !== undefined) {
    tree.root = root;
  } else if (result.root === null) {
    // The app is not on the accessibility bus (it has not registered yet, or it runs elsewhere): say so instead of an empty tree.
    return { ...tree, supported: false, reason: "The app was not found on the accessibility bus. It may still be starting, or it does not expose accessibility." };
  }

  return tree;
}

export async function findLinuxAccessibilityElements(
  input: LinuxAccessibilityFindElementInput,
  context: LinuxAccessibilityContext = {}
): Promise<AccessibilityFindElementResult> {
  const session = sessionInfo(context);

  if (!session.displayAvailable) {
    return {
      supported: false,
      backend: "unavailable",
      candidates: [],
      reason: "No Linux desktop display session is available."
    };
  }

  const result = await pythonAccessibilityResult(
    {
      mode: "find",
      ...(input.appName === undefined ? {} : { appName: input.appName }),
      ...(input.windowId === undefined ? {} : { windowId: input.windowId }),
      ...(input.pid === undefined ? {} : { pid: input.pid }),
      query: input.query,
      ...(input.role === undefined ? {} : { role: input.role }),
      limit: Math.min(Math.max(input.limit ?? 10, 1), 50),
      // Web pages sit several levels below the browser chrome, so the walk must reach them.
      maxDepth: 14,
      maxNodes: 1000,
      includeText: true
    },
    context
  );

  if (!result.supported) {
    return {
      supported: false,
      backend: result.backend,
      candidates: [],
      reason: result.reason
    };
  }

  return {
    supported: true,
    backend: result.backend,
    candidates: (result.candidates ?? []).map(redactCandidate),
    reason: result.reason
  };
}

function unsupportedInspectResult(backend: string, reason: string): AccessibilityInspectElementResult {
  return {
    supported: false,
    backend,
    matched: false,
    ambiguous: false,
    redacted: false,
    reason
  };
}

function unsupportedInvokeResult(backend: string, reason: string, actionName?: string): AccessibilityInvokeActionResult {
  const result: AccessibilityInvokeActionResult = {
    supported: false,
    backend,
    matched: false,
    ambiguous: false,
    performed: false,
    redacted: false,
    reason
  };

  if (actionName !== undefined) {
    result.actionName = actionName;
  }

  return result;
}

function unsupportedSetValueResult(backend: string, reason: string): AccessibilitySetValueResult {
  return {
    supported: false,
    backend,
    matched: false,
    ambiguous: false,
    changed: false,
    redacted: true,
    redactedValue: true,
    reason
  };
}

function unsupportedFocusResult(backend: string, reason: string): AccessibilityFocusElementResult {
  return {
    supported: false,
    backend,
    matched: false,
    ambiguous: false,
    focused: false,
    redacted: false,
    reason
  };
}

export async function inspectLinuxAccessibilityElement(
  input: LinuxAccessibilityInspectElementInput,
  context: LinuxAccessibilityContext = {}
): Promise<AccessibilityInspectElementResult> {
  const session = sessionInfo(context);

  if (!session.displayAvailable) {
    return unsupportedInspectResult("unavailable", "No Linux desktop display session is available.");
  }

  const result = await pythonAccessibilityResult(
    {
      mode: "inspect",
      ...(input.appName === undefined ? {} : { appName: input.appName }),
      ...(input.windowId === undefined ? {} : { windowId: input.windowId }),
      ...(input.pid === undefined ? {} : { pid: input.pid }),
      ...(input.elementId === undefined ? {} : { elementId: input.elementId }),
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.role === undefined ? {} : { role: input.role }),
      // As deep as find: GTK 4 controls sit 10 or more levels down, and an element id from find must resolve here.
      maxDepth: 14,
      maxNodes: 1000,
      includeText: true
    },
    context
  );

  if (!result.supported) {
    return unsupportedInspectResult(result.backend, result.reason);
  }

  const inspectResult: AccessibilityInspectElementResult = {
    supported: true,
    backend: result.backend,
    matched: result.matched ?? false,
    ambiguous: result.ambiguous ?? false,
    redacted: result.redacted ?? false,
    reason: result.reason
  };

  const element = redactElement(result.element);

  if (element !== undefined) {
    inspectResult.element = element;
  }

  return inspectResult;
}

export async function invokeLinuxAccessibilityAction(
  input: LinuxAccessibilityInvokeActionInput,
  context: LinuxAccessibilityContext = {}
): Promise<AccessibilityInvokeActionResult> {
  const session = sessionInfo(context);

  if (!session.displayAvailable) {
    return unsupportedInvokeResult("unavailable", "No Linux desktop display session is available.", input.actionName);
  }

  const result = await pythonAccessibilityResult(
    {
      mode: "invoke_action",
      ...(input.appName === undefined ? {} : { appName: input.appName }),
      ...(input.windowId === undefined ? {} : { windowId: input.windowId }),
      ...(input.pid === undefined ? {} : { pid: input.pid }),
      ...(input.elementId === undefined ? {} : { elementId: input.elementId }),
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.role === undefined ? {} : { role: input.role }),
      actionName: input.actionName,
      requireExactMatch: input.requireExactMatch ?? false,
      // As deep as find: GTK 4 controls sit 10 or more levels down, and an element id from find must resolve here.
      maxDepth: 14,
      maxNodes: 1000,
      includeText: true
    },
    context
  );

  if (!result.supported) {
    return unsupportedInvokeResult(result.backend, result.reason, input.actionName);
  }

  const actionResult: AccessibilityInvokeActionResult = {
    supported: true,
    backend: result.backend,
    matched: result.matched ?? false,
    ambiguous: result.ambiguous ?? false,
    performed: result.performed ?? false,
    redacted: result.redacted ?? false,
    reason: result.reason
  };

  if (result.actionName !== undefined) {
    actionResult.actionName = result.actionName;
  } else {
    actionResult.actionName = input.actionName;
  }

  const target = redactElement(result.element);

  if (target !== undefined) {
    actionResult.target = target;
  }

  return actionResult;
}

export async function setLinuxAccessibilityValue(
  input: LinuxAccessibilitySetValueInput,
  context: LinuxAccessibilityContext = {}
): Promise<AccessibilitySetValueResult> {
  const session = sessionInfo(context);

  if (!session.displayAvailable) {
    return unsupportedSetValueResult("unavailable", "No Linux desktop display session is available.");
  }

  const result = await pythonAccessibilityResult(
    {
      mode: "set_value",
      ...(input.appName === undefined ? {} : { appName: input.appName }),
      ...(input.windowId === undefined ? {} : { windowId: input.windowId }),
      ...(input.pid === undefined ? {} : { pid: input.pid }),
      ...(input.elementId === undefined ? {} : { elementId: input.elementId }),
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.role === undefined ? {} : { role: input.role }),
      value: input.value,
      // As deep as find: GTK 4 controls sit 10 or more levels down, and an element id from find must resolve here.
      maxDepth: 14,
      maxNodes: 1000,
      includeText: false
    },
    context
  );

  if (!result.supported) {
    return unsupportedSetValueResult(result.backend, result.reason);
  }

  const setResult: AccessibilitySetValueResult = {
    supported: true,
    backend: result.backend,
    matched: result.matched ?? false,
    ambiguous: result.ambiguous ?? false,
    changed: result.changed ?? false,
    redacted: true,
    redactedValue: true,
    reason: result.reason
  };

  const target = redactElement(result.element);

  if (target !== undefined) {
    setResult.target = target;
  }

  return setResult;
}

export async function focusLinuxAccessibilityElement(
  input: LinuxAccessibilityFocusElementInput,
  context: LinuxAccessibilityContext = {}
): Promise<AccessibilityFocusElementResult> {
  const session = sessionInfo(context);

  if (!session.displayAvailable) {
    return unsupportedFocusResult("unavailable", "No Linux desktop display session is available.");
  }

  const result = await pythonAccessibilityResult(
    {
      mode: "focus_element",
      ...(input.appName === undefined ? {} : { appName: input.appName }),
      ...(input.windowId === undefined ? {} : { windowId: input.windowId }),
      ...(input.pid === undefined ? {} : { pid: input.pid }),
      ...(input.elementId === undefined ? {} : { elementId: input.elementId }),
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.role === undefined ? {} : { role: input.role }),
      // As deep as find: GTK 4 controls sit 10 or more levels down, and an element id from find must resolve here.
      maxDepth: 14,
      maxNodes: 1000,
      includeText: false
    },
    context
  );

  if (!result.supported) {
    return unsupportedFocusResult(result.backend, result.reason);
  }

  const focusResult: AccessibilityFocusElementResult = {
    supported: true,
    backend: result.backend,
    matched: result.matched ?? false,
    ambiguous: result.ambiguous ?? false,
    focused: result.focused ?? false,
    redacted: result.redacted ?? false,
    reason: result.reason
  };

  const target = redactElement(result.element);

  if (target !== undefined) {
    focusResult.target = target;
  }

  return focusResult;
}
