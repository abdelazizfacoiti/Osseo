#!/usr/bin/env python3
"""Osseo background viewer: a small window that shows the agents' background displays.

With --grid it is one window for every agent of this home: a tile per background display, each with its
display name, that grows to the whole window on a click and goes back with Back. New agents appear as their
display is recorded (run/background-displays/). Without --grid it shows one display (--frame).

It reads a picture file written by the frame source and the run-state files
under the agent home. It never captures the screen and never writes into the
agent home. Pause, Resume and Stop run the same `osseo agent ...` commands
the terminal uses, only on a real click.
"""
import argparse
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from overlay_input import device_node_from_props, node_is_physical  # noqa: E402

import gi  # noqa: E402
gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GdkPixbuf, GLib, Gtk  # noqa: E402

REFRESH_MS = 500
EMPTY_CLOSE_SECONDS = 60
TITLE = "Osseo background view"
ALL_LABELS = {"pause": "Pause all", "resume": "Resume all", "stop": "Stop all"}
TAKE_REASON = "The person took control of this agent's desktop. Wait: the pause ends when they give control back."
AGENT_LABELS = {"pause": "Pause this agent", "resume": "Resume this agent", "stop": "Stop this agent"}
WORKING = "Working on the background display"

# Same commands as the CLI: agent pause / agent resume --pause / agent stop.
ACTIONS = {
    "pause": ["agent", "pause"],
    "resume": ["agent", "resume", "--pause"],
    "stop": ["agent", "stop"],
}


def run_dir(agent_home):
    return os.path.join(agent_home, "run")


def read_status(agent_home, have_frame):
    """Status line from the run-state files. Reading only."""
    run = run_dir(agent_home)
    if os.path.exists(os.path.join(run, "stop.requested")):
        return "Stopped"
    if os.path.exists(os.path.join(run, "takeover.active")):
        return "Waiting for you"
    if os.path.exists(os.path.join(run, "pause.requested")):
        return "Paused"
    if not have_frame:
        return "Waiting for the first picture"
    return WORKING


def safe_session(session_id):
    """run/sessions/<name>: the session id as the server writes the folder name."""
    cleaned = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in str(session_id or ""))[:120]
    return cleaned or "session"


def session_state(agent_home, session_id):
    """'Stopped' or 'Paused' when that one agent was stopped or paused (run/sessions/<id>/), else None. Reading only."""
    if not session_id:
        return None
    folder = os.path.join(run_dir(agent_home), "sessions", safe_session(session_id))
    if os.path.exists(os.path.join(folder, "stop.requested")):
        return "Stopped"
    if os.path.exists(os.path.join(folder, "pause.requested")):
        return "Paused"
    return None


def current_event_device_name():
    event = Gtk.get_current_event()
    if event is None:
        return None, None
    try:
        device = event.get_source_device()
        return event, device
    except Exception:
        return event, None


def pointer_activated():
    event = Gtk.get_current_event()
    if event is None:
        return False
    return event.type in {Gdk.EventType.BUTTON_RELEASE, Gdk.EventType.BUTTON_PRESS, Gdk.EventType.TOUCH_END}


def synthetic_source():
    _, device = current_event_device_name()
    try:
        return device is not None and "xtest" in (device.get_name() or "").lower()
    except Exception:
        return False


def physical_source():
    """True only when the click provably came from real hardware (not uinput, not XTEST)."""
    _, device = current_event_device_name()
    if device is None:
        return False
    try:
        device_id = device.get_property("device-id")
        props = subprocess.run(["xinput", "list-props", str(device_id)], capture_output=True, text=True, timeout=1)
        return props.returncode == 0 and node_is_physical(device_node_from_props(props.stdout))
    except Exception:
        return False


def slot_of(display):
    """A display as a folder name, as `osseo viewer` writes it: ":90" -> "90"."""
    return "".join(ch for ch in display if ch.isalnum() or ch == "-") or "display"


def recorded_displays(agent_home):
    """The displays the servers recorded, oldest session first. Reading only."""
    return list(recorded_agents(agent_home))


def recorded_agents(agent_home):
    """{display: activity} for every recorded display; activity is the agent's last action ({label, outcome, at}) or None."""
    return {display: record.get("activity") for display, record in recorded_records(agent_home).items()}


def recorded_records(agent_home):
    """{display: record} for every live recorded display, oldest session first. A record holds the activity, the
    agent's number, the client's name and the window title the server last saw (see writeBackgroundRecord)."""
    found = {}
    folder = os.path.join(run_dir(agent_home), "background-displays")
    try:
        names = sorted(name for name in os.listdir(folder) if name.endswith(".json"))
    except OSError:
        names = []
    for name in names:
        try:
            with open(os.path.join(folder, name), encoding="utf-8") as handle:
                record = json.load(handle)
            display = record.get("display")
            activity = record.get("activity")
            # A record left by a server that died names a display whose X socket is gone: no tile for it.
            live = not display.startswith(":") or os.path.exists(f"/tmp/.X11-unix/X{display[1:]}") if isinstance(display, str) else False
            if isinstance(display, str) and live and display not in found:
                record["activity"] = activity if isinstance(activity, dict) else None
                found[display] = record
        except (OSError, ValueError, AttributeError):
            pass
    # Cards in the agents' own order (Agent 1, Agent 2, ...), not by session id.
    ordered = sorted(found.items(), key=lambda item: (item[1].get("agent") if isinstance(item[1].get("agent"), int) else 999, item[0]))
    return dict(ordered)


def activity_words(activity):
    """The line under a tile: the agent's last action, or that it waits for the person."""
    if not activity:
        return "Starting"
    label = str(activity.get("label") or "Working")[:60]
    outcome = activity.get("outcome")
    if outcome == "waiting":
        return f"Waiting for you: {label}"
    if outcome == "failed":
        return f"{label} (failed)"
    if outcome == "held":
        return f"{label} (held: paused or stopped)"
    if outcome == "running":
        return f"{label}..."
    return label


# Colors (dark theme): card, text, and one color per state of the agent's last action.
CARD = (0.15, 0.16, 0.18)
CARD_HOVER = (0.19, 0.21, 0.24)
TEXT = (0.92, 0.93, 0.95)
MUTED = (0.60, 0.63, 0.68)
ACCENT = (0.30, 0.55, 1.0)
STATE_COLORS = {
    "running": (0.30, 0.55, 1.0),
    "done": (0.25, 0.73, 0.31),
    "failed": (0.97, 0.32, 0.29),
    "waiting": (0.96, 0.63, 0.04),
    "held": (0.80, 0.60, 0.25),
    None: (0.55, 0.58, 0.62),
}
HEADER = 28
FOOTER = 40


def ago(stamp, now=None):
    """'just now', '12 s ago', '3 min ago' for an ISO time; '' when unknown."""
    if not stamp:
        return ""
    try:
        from datetime import datetime, timezone
        then = datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
        seconds = int(((now or datetime.now(timezone.utc)) - then).total_seconds())
    except (ValueError, TypeError):
        return ""
    if seconds < 5:
        return "just now"
    if seconds < 60:
        return f"{seconds} s ago"
    if seconds < 3600:
        return f"{seconds // 60} min ago"
    return f"{seconds // 3600} h ago"


BROWSER_SUFFIX = (" - Google Chrome", " — Mozilla Firefox", " - Mozilla Firefox", " - Chromium", " - Brave", " — Blender")


def clean_title(title):
    """A window title without the browser's own name at the end: the card says which agent, not which browser."""
    title = str(title or "").strip()
    for suffix in BROWSER_SUFFIX:
        if title.endswith(suffix) and len(title) > len(suffix):
            return title[: -len(suffix)]
    return title


def agent_name(display, record, index):
    """'Agent 2' from the agent's stable number, else its place in the grid."""
    number = record.get("agent") if isinstance(record, dict) else None
    return f"Agent {number}" if isinstance(number, int) and number > 0 else f"Agent {index + 1}"


def default_size(grid):
    """About half the monitor's work area for the agents window (two cards side by side stay readable)."""
    try:
        display = Gdk.Display.get_default()
        monitor = display.get_primary_monitor() or display.get_monitor(0)
        area = monitor.get_workarea()
        if grid:
            width = max(640, min(1280, int(area.width * 0.5)))
            return width, max(420, min(int(width * 0.66), area.height - 80))
        return 640, 400
    except Exception:
        return (960, 620) if grid else (640, 400)


def card_layout(count, width, height, gap=12):
    """Card rectangles (x, y, w, h) for `count` agents in a width x height area. Each card holds a header, a 16:10
    picture and a footer; the grid picks the column count that gives the biggest pictures."""
    if count <= 0 or width <= 0 or height <= 0:
        return []
    best = None
    for columns in range(1, count + 1):
        rows = (count + columns - 1) // columns
        cell_w = (width - gap * (columns + 1)) / columns
        cell_h = (height - gap * (rows + 1)) / rows
        picture_w = min(cell_w, (cell_h - HEADER - FOOTER) * 1.6)
        if picture_w <= 0:
            continue
        if best is None or picture_w > best[0]:
            best = (picture_w, columns, rows)
    if best is None:
        best = (1, 1, count)
    picture_w, columns, rows = best
    card_w = int(picture_w)
    card_h = int(picture_w / 1.6) + HEADER + FOOTER
    used_w = columns * card_w + (columns - 1) * gap
    used_h = rows * card_h + (rows - 1) * gap
    left = max(gap, (width - used_w) // 2)
    top = max(gap, (height - used_h) // 2)
    cards = []
    for index in range(count):
        row, column = divmod(index, columns)
        cards.append((left + column * (card_w + gap), top + row * (card_h + gap), card_w, card_h))
    return cards


def rounded(cr, x, y, width, height, radius=8):
    import math
    cr.new_sub_path()
    cr.arc(x + width - radius, y + radius, radius, -math.pi / 2, 0)
    cr.arc(x + width - radius, y + height - radius, radius, 0, math.pi / 2)
    cr.arc(x + radius, y + height - radius, radius, math.pi / 2, math.pi)
    cr.arc(x + radius, y + radius, radius, math.pi, 3 * math.pi / 2)
    cr.close_path()


def fit_text(cr, text, width):
    """The text, cut with an ellipsis to fit width pixels in the current font."""
    if cr.text_extents(text).x_advance <= width:
        return text
    while text and cr.text_extents(text + "…").x_advance > width:
        text = text[:-1]
    return text + "…" if text else ""


def grid_layout(count, width, height, gap=8, label=18):
    """Tile rectangles (x, y, w, h) for `count` pictures in a width x height area, as square a grid as fits."""
    if count <= 0 or width <= 0 or height <= 0:
        return []
    columns = 1
    while columns * columns < count:
        columns += 1
    rows = (count + columns - 1) // columns
    tile_w = max(1, (width - gap * (columns + 1)) // columns)
    tile_h = max(1, (height - gap * (rows + 1)) // rows)
    tiles = []
    for index in range(count):
        row, column = divmod(index, columns)
        tiles.append((gap + column * (tile_w + gap), gap + row * (tile_h + gap), tile_w, max(1, tile_h - label)))
    return tiles


def draw_picture(cr, pixbuf, x, y, width, height):
    source_w, source_h = pixbuf.get_width(), pixbuf.get_height()
    scale = min(width / source_w, height / source_h)
    target_w, target_h = max(1, int(source_w * scale)), max(1, int(source_h * scale))
    scaled = pixbuf.scale_simple(target_w, target_h, GdkPixbuf.InterpType.BILINEAR)
    Gdk.cairo_set_source_pixbuf(cr, scaled, x + (width - target_w) / 2, y + (height - target_h) / 2)
    cr.paint()


class ViewerWindow(Gtk.Window):
    def __init__(self, frame, agent_home, cli, title=TITLE, offset=0, frames_root=None):
        super().__init__(type=Gtk.WindowType.TOPLEVEL)
        self.frame = frame
        # Grid mode: frames_root/<slot>/frame.png for every recorded display; `zoomed` is the display shown whole.
        self.frames_root = frames_root
        self.tiles = []
        self.activities = {}
        self.records = {}
        self.hover = None
        self.controlled = set()
        self.pictures = {}
        self.zoomed = None
        self.tile_rects = []
        self.agent_home = agent_home
        self.cli = list(cli)
        self.pixbuf = None
        self.frame_mtime = None
        self.set_title(title)
        settings = Gtk.Settings.get_default()
        if settings is not None:
            # The pictures sit on a dark ground; the buttons and the status line follow it.
            settings.set_property("gtk-application-prefer-dark-theme", True)
        self.set_default_size(*default_size(frames_root is not None))
        if offset > 0:
            # Several agents, several viewers: start each a little apart so none hides another.
            self.move(40 + 60 * offset, 40 + 60 * offset)
        self.set_resizable(True)
        self.set_focus_on_map(False)
        self.connect("destroy", lambda *_: Gtk.main_quit())

        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4)
        self.add(box)
        self.area = Gtk.DrawingArea()
        self.area.set_hexpand(True)
        self.area.set_vexpand(True)
        self.area.connect("draw", self.on_draw)
        self.area.add_events(Gdk.EventMask.BUTTON_PRESS_MASK | Gdk.EventMask.POINTER_MOTION_MASK | Gdk.EventMask.LEAVE_NOTIFY_MASK)
        self.area.connect("button-press-event", self.on_area_press)
        self.area.connect("motion-notify-event", self.on_motion)
        self.area.connect("leave-notify-event", lambda *_: self.set_hover(None))
        box.pack_start(self.area, True, True, 0)
        self.status = Gtk.Label(label="")
        self.status.set_xalign(0)
        self.status.set_margin_start(8)
        box.pack_start(self.status, False, False, 0)
        row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
        row.set_margin_start(8)
        row.set_margin_end(8)
        row.set_margin_bottom(8)
        self.buttons = {}
        self.back = Gtk.Button(label="Back to all agents")
        self.back.set_can_focus(False)
        self.back.connect("clicked", lambda *_: self.zoom(None))
        self.back.set_no_show_all(True)
        row.pack_start(self.back, False, False, 0)
        # Take control: the agent's own desktop comes in front of the person to use directly; pressed again, it hides.
        self.take = Gtk.Button(label="Take control")
        self.take.set_can_focus(False)
        self.take.set_focus_on_click(False)
        self.take.connect("clicked", self.on_take)
        self.take.set_no_show_all(True)
        row.pack_start(self.take, False, False, 0)
        for key, label in ALL_LABELS.items() if frames_root else (("pause", "Pause"), ("resume", "Resume"), ("stop", "Stop")):
            button = Gtk.Button(label=label)
            # Keyboard activation (focus + space/enter) must not work; only a pointer click does.
            button.set_can_focus(False)
            button.set_focus_on_click(False)
            button.connect("clicked", self.on_button, key)
            if key == "stop":
                button.get_style_context().add_class("destructive-action")
            row.pack_start(button, True, True, 0)
            self.buttons[key] = button
        if frames_root:
            # Every setting, approvals and agents in the person's browser (osseo panel).
            panel = Gtk.Button(label="Settings")
            panel.set_can_focus(False)
            panel.set_focus_on_click(False)
            panel.set_tooltip_text("Open the Osseo control panel in your browser")
            panel.connect("clicked", self.on_panel)
            row.pack_start(panel, False, False, 0)
        box.pack_start(row, False, False, 0)
        self.refresh()
        GLib.timeout_add(REFRESH_MS, self.tick)

    def stop_file(self):
        return os.path.join(run_dir(self.agent_home), "viewer.stop")

    def tick(self):
        if os.path.exists(self.stop_file()):
            Gtk.main_quit()
            return False
        self.refresh()
        # "12 s ago" under each card moves on even when no picture changed.
        self.ticks = getattr(self, "ticks", 0) + 1
        if self.frames_root is not None and self.tiles and self.ticks % 2 == 0:
            self.area.queue_draw()
        return True

    def on_panel(self, _button):
        if not pointer_activated() or synthetic_source():
            return
        env = dict(os.environ)
        env["OSSEO_HOME"] = self.agent_home
        try:
            subprocess.Popen(self.cli + ["panel"], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        except OSError:
            pass

    def on_take(self, _button):
        if self.zoomed is None or not pointer_activated() or synthetic_source():
            return
        showing = self.zoomed not in self.controlled
        env = dict(os.environ)
        env["OSSEO_HOME"] = self.agent_home
        session = (self.records.get(self.zoomed) or {}).get("sessionId")
        quiet = {"env": env, "stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
        try:
            subprocess.Popen(self.cli + ["viewer", "show" if showing else "hide", "--display", self.zoomed], **quiet)
        except OSError:
            return
        # While the person uses the agent's desktop, the agent waits: two hands on one mouse fight. Only this agent
        # is paused, and handing it back resumes it only when Take control paused it (not a pause from elsewhere)
        # and the press came from real hardware, like every Resume.
        taken = getattr(self, "take_paused", set())
        self.take_paused = taken
        if session and showing and session_state(self.agent_home, session) is None:
            try:
                subprocess.Popen(self.cli + ["agent", "pause", "--session", str(session), "--reason", TAKE_REASON], **quiet)
                taken.add(self.zoomed)
            except OSError:
                pass
        elif session and not showing and self.zoomed in taken:
            taken.discard(self.zoomed)
            if physical_source():
                try:
                    subprocess.Popen(self.cli + ["agent", "resume", "--pause", "--session", str(session)], **quiet)
                except OSError:
                    pass
        if showing:
            self.controlled.add(self.zoomed)
        else:
            self.controlled.discard(self.zoomed)
        self.take.set_label("Give back control" if showing else "Take control")

    def load_grid(self):
        records = recorded_records(self.agent_home)
        if records != self.records:
            self.records = records
            self.area.queue_draw()
        agents = {display: record.get("activity") for display, record in records.items()}
        # An empty master window is clutter: close it a minute after the last agent's desktop is gone. The next
        # background session opens it again by itself (openAgentsViewer).
        if agents:
            self.had_agents = True
            self.empty_since = None
        elif getattr(self, "had_agents", False):
            if getattr(self, "empty_since", None) is None:
                self.empty_since = time.monotonic()
            elif time.monotonic() - self.empty_since > EMPTY_CLOSE_SECONDS:
                Gtk.main_quit()
        if agents != self.activities:
            self.activities = agents
            self.area.queue_draw()
        displays = list(agents)
        if displays != self.tiles:
            self.tiles = displays
            self.pictures = {display: self.pictures.get(display) for display in displays}
            if self.zoomed is not None and self.zoomed not in displays:
                self.zoom(None)
            self.area.queue_draw()
        for display in displays:
            path = os.path.join(self.frames_root, slot_of(display), "frame.png")
            try:
                mtime = os.stat(path).st_mtime_ns
            except OSError:
                continue
            known = self.pictures.get(display)
            if known is not None and known[0] == mtime:
                continue
            try:
                self.pictures[display] = (mtime, GdkPixbuf.Pixbuf.new_from_file(path))
                self.area.queue_draw()
            except Exception:
                pass

    def zoom(self, display):
        """Show one display over the whole window (display), or every agent again (None)."""
        self.zoomed = display
        # Zoomed in, the buttons act on that one agent; on the grid, on every agent.
        labels = AGENT_LABELS if display is not None else ALL_LABELS
        for key, button in self.buttons.items():
            button.set_label(labels[key])
        if display is None:
            self.back.hide()
            self.take.hide()
        else:
            self.back.show()
            self.take.set_label("Give back control" if display in self.controlled else "Take control")
            self.take.show()
        self.refresh()
        self.area.queue_draw()

    def tile_at(self, px, py):
        for display, (x, y, width, height) in zip(self.tiles, self.tile_rects):
            if x <= px <= x + width and y <= py <= y + height:
                return display
        return None

    def set_hover(self, display):
        if display == self.hover:
            return
        self.hover = display
        window = self.area.get_window()
        if window is not None:
            cursor = Gdk.Cursor.new_from_name(window.get_display(), "pointer") if display is not None else None
            window.set_cursor(cursor)
        self.area.queue_draw()

    def on_motion(self, _area, event):
        if self.frames_root is None or self.zoomed is not None:
            return False
        self.set_hover(self.tile_at(event.x, event.y))
        return False

    def on_area_press(self, _area, event):
        if self.frames_root is None or self.zoomed is not None or event.button != 1:
            return False
        display = self.tile_at(event.x, event.y)
        if display is not None:
            self.set_hover(None)
            self.zoom(display)
            return True
        return False

    def load_frame(self):
        try:
            mtime = os.stat(self.frame).st_mtime_ns
        except OSError:
            return
        if mtime == self.frame_mtime:
            return
        try:
            self.pixbuf = GdkPixbuf.Pixbuf.new_from_file(self.frame)
            self.frame_mtime = mtime
            self.area.queue_draw()
        except Exception:
            # A half-written or missing file: keep the last picture.
            pass

    def refresh(self):
        if self.frames_root is None:
            self.load_frame()
            self.status.set_text(read_status(self.agent_home, self.pixbuf is not None))
            return
        self.load_grid()
        have = any(picture is not None for picture in self.pictures.values())
        state = read_status(self.agent_home, have) if self.tiles else "No agent is working in the background"
        if self.zoomed is not None:
            title = clean_title((self.records.get(self.zoomed) or {}).get("windowTitle"))
            where = f" in {title}" if title else ""
            own = session_state(self.agent_home, (self.records.get(self.zoomed) or {}).get("sessionId"))
            extra = "" if state == WORKING else f" · {state}"
            if own is not None and state == WORKING:
                extra = f" · {own} (this agent only)"
            self.status.set_text(f"{self.name_of(self.zoomed)}{where} · {activity_words(self.activities.get(self.zoomed))}{extra}")
        else:
            count = len(self.tiles)
            waiting = sum(1 for activity in self.activities.values() if activity and activity.get("outcome") == "waiting")
            extra = f", {waiting} waiting for you" if waiting else ""
            text = f"{count} agent{'s' if count != 1 else ''} in the background{extra}" + ("" if state == WORKING else f" · {state}") + " · Click one to see it whole"
            self.status.set_text(text if count else "")
        # Nothing to pause or stop without an agent: the buttons come back with the first one.
        for button in self.buttons.values():
            button.set_visible(bool(self.tiles) or self.frames_root is None)
        self.status.set_visible(bool(self.tiles) or self.frames_root is None)

    def on_draw(self, widget, cr):
        width, height = widget.get_allocated_width(), widget.get_allocated_height()
        cr.set_source_rgb(0.1, 0.1, 0.1)
        cr.paint()
        if self.frames_root is not None:
            return self.draw_grid(cr, width, height)
        if self.pixbuf is None:
            return False
        draw_picture(cr, self.pixbuf, 0, 0, width, height)
        return False

    def name_of(self, display):
        record = self.records.get(display) or {}
        index = self.tiles.index(display) if display in self.tiles else 0
        name = agent_name(display, record, index)
        client = record.get("client")
        return f"{name} · {client}" if client else name

    def global_badge(self):
        """Paused or Stopped holds for every agent at once (the run-state flags are shared): one word for each card."""
        state = read_status(self.agent_home, True)
        return state if state in ("Paused", "Stopped", "Waiting for you") else None

    def draw_grid(self, cr, width, height):
        cr.select_font_face("Sans")
        if not self.tiles:
            self.tile_rects = []
            cr.set_source_rgb(*TEXT)
            cr.set_font_size(15)
            line = "No agent is working in the background"
            extent = cr.text_extents(line)
            cr.move_to((width - extent.x_advance) / 2, height / 2 - 6)
            cr.show_text(line)
            cr.set_source_rgb(*MUTED)
            cr.set_font_size(12)
            hint = "Ask an agent to work in the background: its desktop appears here."
            extent = cr.text_extents(hint)
            cr.move_to((width - extent.x_advance) / 2, height / 2 + 16)
            cr.show_text(hint)
            return False
        if self.zoomed is not None:
            picture = self.pictures.get(self.zoomed)
            if picture is not None:
                draw_picture(cr, picture[1], 0, 0, width, height)
            self.tile_rects = []
            return False
        self.tile_rects = card_layout(len(self.tiles), width, height)
        shared = self.global_badge()
        for display, (x, y, card_w, card_h) in zip(self.tiles, self.tile_rects):
            record = self.records.get(display) or {}
            badge = shared or session_state(self.agent_home, record.get("sessionId"))
            activity = self.activities.get(display)
            outcome = activity.get("outcome") if activity else None
            waiting = outcome == "waiting"
            rounded(cr, x, y, card_w, card_h)
            cr.set_source_rgb(*(CARD_HOVER if display == self.hover else CARD))
            cr.fill()
            # Header: state dot, agent name and client, display at the right.
            cr.set_source_rgb(*STATE_COLORS.get(outcome, STATE_COLORS[None]))
            cr.arc(x + 14, y + HEADER / 2, 4.5, 0, 6.2832)
            cr.fill()
            cr.set_font_size(12.5)
            cr.set_source_rgb(*TEXT)
            cr.move_to(x + 26, y + HEADER / 2 + 4.5)
            cr.show_text(fit_text(cr, self.name_of(display), card_w - 90))
            cr.set_font_size(11)
            cr.set_source_rgb(*MUTED)
            tag = display
            extent = cr.text_extents(tag)
            cr.move_to(x + card_w - 10 - extent.x_advance, y + HEADER / 2 + 4)
            cr.show_text(tag)
            # Picture.
            picture_y = y + HEADER
            picture_h = card_h - HEADER - FOOTER
            cr.set_source_rgb(0.08, 0.08, 0.09)
            cr.rectangle(x, picture_y, card_w, picture_h)
            cr.fill()
            picture = self.pictures.get(display)
            if picture is not None:
                draw_picture(cr, picture[1], x, picture_y, card_w, picture_h)
            else:
                cr.set_source_rgb(*MUTED)
                cr.set_font_size(11)
                text = "Waiting for the first picture"
                extent = cr.text_extents(text)
                cr.move_to(x + (card_w - extent.x_advance) / 2, picture_y + picture_h / 2)
                cr.show_text(text)
            if badge is not None:
                cr.set_font_size(12)
                extent = cr.text_extents(badge)
                pad = 8
                bx, by = x + card_w - extent.x_advance - 2 * pad - 8, picture_y + 8
                rounded(cr, bx, by, extent.x_advance + 2 * pad, 22, 11)
                cr.set_source_rgba(0.96, 0.63, 0.04, 0.95) if badge != "Stopped" else cr.set_source_rgba(0.97, 0.32, 0.29, 0.95)
                cr.fill()
                cr.set_source_rgb(0.1, 0.1, 0.1)
                cr.move_to(bx + pad, by + 15)
                cr.show_text(badge)
            # Footer: the window it works in, then the last action and how long ago.
            cr.set_font_size(11.5)
            cr.set_source_rgb(*TEXT)
            title = clean_title(record.get("windowTitle")) or "No window yet"
            cr.move_to(x + 10, y + card_h - FOOTER + 15)
            cr.show_text(fit_text(cr, str(title), card_w - 20))
            cr.set_font_size(11)
            cr.set_source_rgb(*(STATE_COLORS["waiting"] if waiting else MUTED))
            when = ago(activity.get("at")) if activity else ""
            line = activity_words(activity) + (f" · {when}" if when else "")
            cr.move_to(x + 10, y + card_h - 10)
            cr.show_text(fit_text(cr, line, card_w - 20))
            # Edge: amber while it waits for the person, blue under the pointer.
            if waiting or display == self.hover:
                rounded(cr, x + 1, y + 1, card_w - 2, card_h - 2)
                cr.set_line_width(2)
                cr.set_source_rgb(*(STATE_COLORS["waiting"] if waiting else ACCENT))
                cr.stroke()
        return False

    def on_button(self, _button, key):
        # Only a pointer click counts. Pause and Stop also refuse injected (XTEST) clicks;
        # Resume needs proof of real hardware, like the card buttons.
        if not pointer_activated() or synthetic_source():
            return
        if key == "resume" and not physical_source():
            return
        self.run_action(key)

    def run_action(self, key):
        arguments = ACTIONS[key]
        session = (self.records.get(self.zoomed) or {}).get("sessionId") if self.zoomed is not None else None
        if session:
            # One agent: its own pause and stop (`osseo agent ... --session <id>`); Resume clears both.
            arguments = {"pause": ["agent", "pause"], "resume": ["agent", "resume"], "stop": ["agent", "stop"]}[key] + ["--session", str(session)]
        env = dict(os.environ)
        env["OSSEO_HOME"] = self.agent_home
        try:
            subprocess.Popen(self.cli + arguments, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--frame", default=None)
    parser.add_argument("--grid", default=None, help="folder of <display>/frame.png pictures; shows every agent")
    parser.add_argument("--agent-home", required=True)
    parser.add_argument("--node", default=None)
    parser.add_argument("--entry", default=None)
    parser.add_argument("--title", default=TITLE)
    parser.add_argument("--offset", type=int, default=0)
    parser.add_argument("--selftest", action="store_true")
    options = parser.parse_args()
    cli = [options.node, options.entry] if options.node and options.entry else ["osseo"]
    if options.frame is None and options.grid is None:
        parser.error("--frame or --grid is required")
    window = ViewerWindow(options.frame, options.agent_home, cli, options.title[:80], max(0, min(options.offset, 8)), options.grid)
    if options.selftest:
        report = {"title": window.get_title(), "status": window.status.get_text(), "buttons": sorted(window.buttons), "hasFrame": window.pixbuf is not None}
        if options.grid is not None:
            report["tiles"] = list(window.tiles)
            report["pictures"] = sorted(display for display, picture in window.pictures.items() if picture is not None)
            report["layout"] = grid_layout(len(window.tiles), 640, 360)
            if window.tiles:
                window.zoom(window.tiles[-1])
                report["zoomed"] = window.zoomed
                report["zoomStatus"] = window.status.get_text()
                window.zoom(None)
        print(json.dumps(report))
        return 0
    window.show_all()
    Gtk.main()
    return 0


if __name__ == "__main__":
    sys.exit(main())
