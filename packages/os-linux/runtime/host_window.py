"""
The window a background display (Xephyr) draws into, kept unmapped so it never reaches the person's screen or the
window manager. Xephyr runs with -parent <this window>; its display and every app on it work and are captured as
usual. SIGUSR1 maps the window (the viewer's Take control, a guide), SIGUSR2 unmaps it, SIGTERM ends it. The close
button only unmaps it. Plain Xlib through ctypes on the default visual: Xephyr refuses a parent on another visual
(BadMatch), and GTK picks one.

    python3 host_window.py <width> <height> <title>    -> prints the window id, then waits
"""
import ctypes, ctypes.util, os, select, signal, sys

x = ctypes.cdll.LoadLibrary(ctypes.util.find_library("X11") or "libX11.so.6")
x.XOpenDisplay.restype = ctypes.c_void_p
x.XOpenDisplay.argtypes = [ctypes.c_char_p]
for name in ("XDefaultRootWindow", "XCreateSimpleWindow", "XInternAtom"):
    getattr(x, name).restype = ctypes.c_ulong
x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x.XCreateSimpleWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_ulong]
x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
x.XStoreName.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_char_p]
x.XSetWMProtocols.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.c_int]
for name in ("XMapRaised", "XUnmapWindow", "XDestroyWindow"):
    getattr(x, name).argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x.XFlush.argtypes = [ctypes.c_void_p]
x.XPending.argtypes = [ctypes.c_void_p]
x.XNextEvent.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
x.XConnectionNumber.argtypes = [ctypes.c_void_p]
x.XSelectInput.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_long]

width, height, title = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3].encode()
display = x.XOpenDisplay(None)
if not display:
    sys.exit(2)
window = x.XCreateSimpleWindow(display, x.XDefaultRootWindow(display), 0, 0, width, height, 0, 0, 0x3c3f41)
x.XStoreName(display, window, title)
delete = ctypes.c_ulong(x.XInternAtom(display, b"WM_DELETE_WINDOW", 0))
x.XSetWMProtocols(display, window, ctypes.byref(delete), 1)
x.XSelectInput(display, window, 0)
x.XFlush(display)
print(window, flush=True)

wanted = {"state": None}
signal.signal(signal.SIGUSR1, lambda *_: wanted.update(state="show"))
signal.signal(signal.SIGUSR2, lambda *_: wanted.update(state="hide"))
signal.signal(signal.SIGTERM, lambda *_: wanted.update(state="quit"))
event = ctypes.create_string_buffer(192)
fd = x.XConnectionNumber(display)
while True:
    try:
        select.select([fd], [], [], 0.25)
    except InterruptedError:
        pass
    while x.XPending(display):
        x.XNextEvent(display, event)
        kind = ctypes.c_int.from_buffer(event).value
        if kind == 33:  # ClientMessage: the close button only hides it again.
            x.XUnmapWindow(display, window)
    state, wanted["state"] = wanted["state"], None
    if state == "show":
        x.XMapRaised(display, window)
    elif state == "hide":
        x.XUnmapWindow(display, window)
    elif state == "quit":
        x.XDestroyWindow(display, window)
        x.XFlush(display)
        break
    x.XFlush(display)
