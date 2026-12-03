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
    return "Working on the background display"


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
                found[display] = activity if isinstance(activity, dict) else None
        except (OSError, ValueError, AttributeError):
            pass
    return found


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
    if outcome == "running":
        return f"{label}..."
    return label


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
        self.controlled = set()
        self.pictures = {}
        self.zoomed = None
        self.tile_rects = []
        self.agent_home = agent_home
        self.cli = list(cli)
        self.pixbuf = None
        self.frame_mtime = None
        self.set_title(title)
        self.set_default_size(640, 400)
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
        self.area.add_events(Gdk.EventMask.BUTTON_PRESS_MASK)
        self.area.connect("button-press-event", self.on_area_press)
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
        for key, label in (("pause", "Pause all"), ("resume", "Resume all"), ("stop", "Stop all")) if frames_root else (("pause", "Pause"), ("resume", "Resume"), ("stop", "Stop")):
            button = Gtk.Button(label=label)
            # Keyboard activation (focus + space/enter) must not work; only a pointer click does.
            button.set_can_focus(False)
            button.set_focus_on_click(False)
            button.connect("clicked", self.on_button, key)
            row.pack_start(button, True, True, 0)
            self.buttons[key] = button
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
        return True

    def on_take(self, _button):
        if self.zoomed is None or not pointer_activated() or synthetic_source():
            return
        showing = self.zoomed not in self.controlled
        env = dict(os.environ)
        env["OSSEO_HOME"] = self.agent_home
        try:
            subprocess.Popen(self.cli + ["viewer", "show" if showing else "hide", "--display", self.zoomed], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            return
        if showing:
            self.controlled.add(self.zoomed)
        else:
            self.controlled.discard(self.zoomed)
        self.take.set_label("Hide its window" if showing else "Take control")

    def load_grid(self):
        agents = recorded_agents(self.agent_home)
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
        if display is None:
            self.back.hide()
            self.take.hide()
        else:
            self.back.show()
            self.take.set_label("Hide its window" if display in self.controlled else "Take control")
            self.take.show()
        self.refresh()
        self.area.queue_draw()

    def on_area_press(self, _area, event):
        if self.frames_root is None or self.zoomed is not None or event.button != 1:
            return False
        for display, (x, y, width, height) in zip(self.tiles, self.tile_rects):
            if x <= event.x <= x + width and y <= event.y <= y + height + 18:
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
            self.status.set_text(f"Agent on {self.zoomed}: {activity_words(self.activities.get(self.zoomed))}. {state}.")
        else:
            count = len(self.tiles)
            waiting = sum(1 for activity in self.activities.values() if activity and activity.get("outcome") == "waiting")
            extra = f", {waiting} waiting for you" if waiting else ""
            self.status.set_text(f"{count} agent{'s' if count != 1 else ''}{extra}: {state}" + (". Click one to see it whole." if count else ""))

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

    def draw_grid(self, cr, width, height):
        if self.zoomed is not None:
            picture = self.pictures.get(self.zoomed)
            if picture is not None:
                draw_picture(cr, picture[1], 0, 0, width, height)
            self.tile_rects = []
            return False
        self.tile_rects = grid_layout(len(self.tiles), width, height)
        for display, (x, y, tile_w, tile_h) in zip(self.tiles, self.tile_rects):
            cr.set_source_rgb(0.18, 0.18, 0.18)
            cr.rectangle(x, y, tile_w, tile_h)
            cr.fill()
            picture = self.pictures.get(display)
            if picture is not None:
                draw_picture(cr, picture[1], x, y, tile_w, tile_h)
            activity = self.activities.get(display)
            waiting = bool(activity) and activity.get("outcome") == "waiting"
            if waiting:
                # An agent waiting for the person gets an amber edge, so it stands out among the tiles.
                cr.set_source_rgb(0.96, 0.62, 0.04)
                cr.set_line_width(3)
                cr.rectangle(x + 1.5, y + 1.5, tile_w - 3, tile_h - 3)
                cr.stroke()
            cr.select_font_face("Sans")
            cr.set_font_size(12)
            cr.set_source_rgb(0.85, 0.85, 0.85)
            cr.move_to(x + 2, y + tile_h + 14)
            title = f"Agent on {display}"
            cr.show_text(title)
            extent = cr.text_extents(title)
            cr.set_source_rgb(0.96, 0.62, 0.04) if waiting else cr.set_source_rgb(0.6, 0.6, 0.6)
            cr.move_to(x + 2 + extent.x_advance + 10, y + tile_h + 14)
            cr.show_text(activity_words(activity))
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
