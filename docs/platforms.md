# Platforms

`osseo doctor` shows what works on the current machine.

| System | Session | Status |
|---|---|---|
| Linux x86_64 | X11 | **Supported.** Windows, keyboard and mouse, screenshots, accessibility, OCR, side panel and cards. |
| Linux x86_64 | Wayland with XWayland | Supported for XWayland windows (most apps). Native Wayland windows cannot be listed or driven. |
| Linux x86_64 | Native Wayland only | Experimental: `OSSEO_WAYLAND_PORTAL=1` sends input and screenshots through the desktop portal after one consent; not yet tested on a real Wayland login. Alternative: `execution.placement: "background"` (a separate X display). |
| Linux | No display | Tools that need no screen: files, shell, the agent's headless browser, tasks, workflows. |
| Windows 10/11 | Desktop | **Experimental.** Windows, input, screenshots, clipboard, UI Automation, screen text (Windows OCR), cards, tray, Stop shortcut and the shared host pass their checks on Windows 11 with Defender on. Cards are off unless turned on (`install-from-source.ps1` turns them on). |
| macOS | | Not started. Desktop tools answer `unsupported_platform`. |

## Linux packages

`osseo setup deps` lists what is missing and installs it with `--apply`. The full list is in
[`requirements-linux.txt`](../requirements-linux.txt): `xdotool`, `wmctrl`, `x11-utils`, `scrot`, `ffmpeg`,
`tesseract-ocr`, `xclip`, `python3-gi`, `python3-pyatspi` (the accessibility tree), `libnotify-bin`, `xinput` and
`xserver-xephyr` (the background display). Chrome or Chromium is used for the agent's own browser.

## Windows and Microsoft Defender

On 28 November 2026 Defender's script scan refused Osseo's PowerShell helper (`HackTool:PowerShell/EmpireGetScreenshot.C`),
so no desktop tool worked. Since then window listing, screen capture, input and the clipboard run inside Osseo's own
Node process through [koffi](https://koffi.dev) (Windows' own functions, called directly), and the PowerShell helper
only reads controls (UI Automation), reads screen text and converts pictures. On Windows 11 with real-time protection
on (29 November 2026) the desktop check passed 32/32, the live check 50/50 with cards and 53/53 through the shared
host, and Defender recorded no detection. Keep your antivirus on and do not add an exclusion for Osseo.

## Windows card buttons

A card button acts only on a click that Windows marks as coming from a mouse. Clicks sent by software are ignored,
so an agent cannot approve its own action or press Resume. This also covers some remote desktop tools and virtual
machine mouse helpers (for example the SPICE guest agent in a QEMU/KVM VM, which resends the pointer from software).
The card then says so; use `osseo confirm <id>`, `osseo deny <id>` and `osseo agent stop` instead.

## Known limits

- Agents work on your screen by default. Ask an agent to "work in the background" and only that session moves to its
  own hidden display (it calls `status { placement: "background" }`); ask it to come back and it returns. Other
  sessions stay where they are. `osseo placement foreground|background` (or `execution.placement` in config.json)
  sets where new sessions start; it does not move running ones. In the background an agent cannot reach windows on
  your screen and says so; it opens the app or site again on its own display. Its browser keeps a stable profile
  (`background-1`, `background-2`, ...), so a site you log into once through Take control stays logged in for the
  next background session. Each agent session gets its own background display, so several agents can
  work at once. On Linux the agents' desktops stay hidden and one window, Osseo agents, opens by itself with a tile
  per agent and its last action (click one to see it whole; Take control brings that desktop in front of you and pauses that agent until you press Give back control).
  Cards and the side panel stay away in background placement; approvals still ask. `execution.backgroundWindow:
  "visible"` keeps each desktop's window on screen, `execution.backgroundViewer: false` stops the window opening
  by itself; `osseo viewer start --separate` opens one window per agent instead. Every desktop action works there, including reading
  controls (`ui.*`); apps there run as you, with your settings, and browsers use a profile kept for the background
  display. Snap apps (Firefox, Blender on Ubuntu) work there; Blender starts on its OpenGL backend because the
  background display has no Vulkan, and Firefox's background profiles skip the first-run pages.
- On Windows, `execution.placement: "background"` works on a hidden desktop in your own session (no admin rights).
  Apps and the agent's browser open there; the Osseo agents window (opens by itself, or `osseo viewer start`) shows
  each desktop as a tile with Pause, Resume and Stop. Lanes work as on Linux. Reading
  controls (`ui.*`), pictures and OCR work there. Guide marks (`guide.show`) appear in the viewer, over its
  picture of that desktop; with `waitForClick`, your click on a marked box in the viewer goes to the app. Key combinations reach the app there;
  Win+arrows, Win+D and Win+M act on the hidden windows (there is no Start menu or taskbar). Windows 11 Notepad
  restores unsaved tabs, so a hidden desktop's Notepad can show your unsaved notes; save or close them first if that
  matters. Opening a URL in your default browser is refused: the agent uses its
  own browser.
- Apps with no accessibility tree (Blender, games, some custom-drawn tools) are read by OCR and clicked by position:
  it works, but it is slower and less exact than numbered controls.
- Password, one-time-code and card fields are never typed into, on any platform.
- Windows does not let a normal process send input to an administrator window; UAC prompts and the lock screen are
  for the person.

Windows background placement gaps still open: [notes/windows-background-gaps.md](notes/windows-background-gaps.md).

Engineering detail on the Windows port and session types: [notes/windows-port.md](notes/windows-port.md).
