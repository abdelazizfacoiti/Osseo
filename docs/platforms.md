# Platforms

`osseo doctor` shows what works on the current machine.

| System | Session | Status |
|---|---|---|
| Linux x86_64 | X11 | **Supported.** Windows, keyboard and mouse, screenshots, accessibility, OCR, side panel and cards. |
| Linux x86_64 | Wayland with XWayland | Supported for XWayland windows (most apps). Native Wayland windows cannot be listed or driven. |
| Linux x86_64 | Native Wayland only | Experimental: `OSSEO_WAYLAND_PORTAL=1` sends input and screenshots through the desktop portal after one consent; not yet tested on a real Wayland login. Alternative: `execution.placement: "background"` (a separate X display). |
| Linux | No display | Tools that need no screen: files, shell, the agent's headless browser, tasks, workflows. |
| Windows 10/11 | Desktop | **Experimental.** Microsoft Defender currently blocks desktop control (see below). The agent's own browser works. With the helper running, the desktop checks pass on a Windows test machine. Cards are off unless turned on (`install-from-source.ps1` turns them on). |
| macOS | | Not started. Desktop tools answer `unsupported_platform`. |

## Linux packages

`osseo setup deps` lists what is missing and installs it with `--apply`. The full list is in
[`requirements-linux.txt`](../requirements-linux.txt): `xdotool`, `wmctrl`, `x11-utils`, `scrot`, `ffmpeg`,
`tesseract-ocr`, `xclip`, `python3-gi`, `python3-pyatspi` (the accessibility tree), `libnotify-bin`, `xinput` and
`xserver-xephyr` (the background display). Chrome or Chromium is used for the agent's own browser.

## Windows and Microsoft Defender

Windows, mouse, keyboard, screenshots, clipboard and window reading all go through one PowerShell helper,
`windows-helper.ps1`. On a fresh Windows 11 with Defender definitions of 27 November 2026, Defender's script scan
refused it as `HackTool:PowerShell/EmpireGetScreenshot.C`: the screenshot code resembles a module of the Empire
attack toolkit. While it is blocked, none of the desktop tools work. The agent's own browser does. (Osseo's file and shell tools are only in the full tool profile.)
`osseo doctor` and `osseo setup guide` say so (`helper_blocked_by_antivirus`).

On GitHub's Windows runner, where Defender's real-time protection is off, the desktop checks pass (29 November 2026): the server drives a real window with and without the cards, reads text with Windows OCR, picks a file in the Open dialog, shares one host and panel between two sessions and pauses itself on repeated no-effect clicks. That shows the code works; it says nothing about antivirus on your machine. Keep your antivirus on and do
not add an exclusion for Osseo: a tool that reads the screen and sends input should stay open to inspection.

## Windows card buttons

A card button acts only on a click that Windows marks as coming from a mouse. Clicks sent by software are ignored,
so an agent cannot approve its own action or press Resume. This also covers some remote desktop tools and virtual
machine mouse helpers (for example the SPICE guest agent in a QEMU/KVM VM, which resends the pointer from software).
The card then says so; use `osseo confirm <id>`, `osseo deny <id>` and `osseo agent stop` instead.

## Known limits

- On Windows there is no tray icon, viewer window, background placement or Stop keyboard shortcut yet.
- Apps with no accessibility tree (Blender, games, some custom-drawn tools) are read by OCR and clicked by position:
  it works, but it is slower and less exact than numbered controls.
- Password, one-time-code and card fields are never typed into, on any platform.
- Windows does not let a normal process send input to an administrator window; UAC prompts and the lock screen are
  for the person.

Engineering detail on the Windows port and session types: [notes/windows-port.md](notes/windows-port.md).
