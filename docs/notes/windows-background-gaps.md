# Windows background placement: what is left (2026-12-02)

Linux background placement does everything normal mode does (`scripts/background-check.mjs`, 35/35), with
several agents at once and one viewer window for all of them. Windows background placement (hidden desktop)
passes `scripts/windows-background-check.mjs` 33/33 in the VM with Defender on, but these gaps remain:

1. **Windows-key shortcuts are refused** on the hidden desktop (`background_shortcut_unsupported`). It has no
   Start menu or taskbar. Work in progress on branch `windows-background-wip` (not run in the VM yet): Win+Up,
   Down, Left, Right, D and M act on the hidden windows directly, and other Win combinations go to the app
   with the Windows key held (through `pressWithModifiers`). Add a check (Win+Up maximizes Notepad, Win+Left puts
   it on the left half) and run it in the VM.
2. **No combined agents window.** `osseo viewer start` on Windows opens one viewer per agent; the Linux grid
   (`viewer.py --grid`, `viewer frames --all`) has no Windows counterpart. Needed: a grid mode in
   `windows-viewer-script.ts` (a tile per `run/background-displays/*.json`, click to zoom, Back) and
   `viewer frames --all` using `captureWindowsFrame` for `osseo-bg-*` names. Guide marks and guide clicks must
   keep working in the zoomed view.
3. **Guide clicks in the viewer are not verified with a person's real click.** The check stands in for the
   viewer by running `osseo viewer guide-click`. A person should run the check, click the marked box in the
   viewer with their own mouse, and confirm the wait ends and the app gets the click. Host-injected VM input
   must not be used as proof of the real-click guard.
