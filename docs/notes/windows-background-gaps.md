# Windows background placement: what is left (2026-12-05)

Windows background placement (hidden desktop) now matches Linux for lanes, `open { app, file }`, the one agents
window, per-agent Pause/Resume/Stop and the control panel. Checked in the Windows 11 VM:
`scripts/windows-lanes-check.mjs` 18/18, `scripts/windows-background-check.mjs` 33/33.

What differs or is not proven:

1. **No Take control.** A hidden desktop is never on the person's screen. Logging a site in for the background agent
   has no equivalent of the Linux button yet; log in while the session is in foreground placement with the same
   browser profile, or use guide marks with `waitForClick` in the viewer.
2. **A person's real click in the viewer is not verified.** The check stands in for it with
   `osseo viewer guide-click`. A person should run `windows-background-check.mjs --click-test`, and click a guide
   box and Stop with their own mouse. Host-injected VM input is not proof of the real-click guard.
3. **No Start menu or taskbar** on a hidden desktop: Windows-key shortcuts other than the window ones go to the app.
4. **Windows 11 Notepad restores unsaved tabs** in every new instance, hidden desktops included.

## Apps that restore their last session

Windows 11 Notepad reopens earlier windows, including unsaved text, when it starts. On a background desktop those
windows appear there, can cover each other and can push controls off the desktop (seen in testing with 21 restored
windows). Turn off Notepad's "continue previous session" setting before running the checks.
