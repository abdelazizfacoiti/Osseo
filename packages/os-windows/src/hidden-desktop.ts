import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HelperError, type HelperTransport } from "./helper.js";
import { encodePng } from "./native-desktop.js";

/*
 * Background placement on Windows: a second, hidden desktop in the person's own session (CreateDesktopW), the
 * counterpart of the nested X display on Linux. Apps the agent opens start there, so nothing appears on the person's
 * screen and their mouse and keyboard stay theirs.
 *
 * Nothing on a hidden desktop is drawn to the screen, so:
 *   - pictures come from each window itself (PrintWindow with full content);
 *   - input goes to the window as messages (PostMessage), never through the real cursor or keyboard. A paste
 *     (Ctrl+V) is sent as typed characters, because a posted key carries no Ctrl;
 *   - "the screen" is the active hidden window: the one the agent last focused, opened or clicked.
 * UI Automation is not offered here (as on Linux, where ui.* is refused in background placement); `see` falls back to
 * reading text from the picture. No administrator rights are needed.
 */

type Fn = (...args: unknown[]) => unknown;
interface Rect { left: number; top: number; right: number; bottom: number }

interface Api {
  koffi: { sizeof: (type: unknown) => number };
  StartupInfo: unknown;
  CreateDesktopW: Fn; OpenDesktopW: Fn; CloseDesktop: Fn; EnumDesktopWindows: Fn; CreateProcessW: Fn; CloseHandle: Fn;
  IsWindowVisible: Fn; IsWindow: Fn; GetWindowRect: Fn; GetWindowTextLengthW: Fn; GetWindowTextW: Fn; GetClassNameW: Fn;
  GetWindowThreadProcessId: Fn; AttachThreadInput: Fn; GetKeyboardState: Fn; SetKeyboardState: Fn; SendMessageTimeoutW: Fn; GetCurrentThreadId: Fn; ChildWindowFromPointEx: Fn; EnumChildWindows: Fn; GetAncestor: Fn; GetGUIThreadInfo: Fn; PostMessageW: Fn;
  GetDC: Fn; ReleaseDC: Fn; PrintWindow: Fn; CreateCompatibleDC: Fn; CreateCompatibleBitmap: Fn; SelectObject: Fn;
  GetDIBits: Fn; DeleteObject: Fn; DeleteDC: Fn; GetSystemMetrics: Fn; SetThreadDesktop: Fn; GetThreadDesktop: Fn; ShowWindow: Fn; IsZoomed: Fn; IsIconic: Fn; SetWindowPos: Fn;
}

let loaded: Api | undefined;
function load(): Api {
  if (loaded !== undefined) return loaded;
  const koffi = createRequire(import.meta.url)("koffi") as {
    load: (name: string) => { func: (signature: string) => Fn };
    struct: (name: string, fields: Record<string, string>) => unknown;
    proto: (signature: string) => unknown;
    sizeof: (type: unknown) => number;
  };
  const u = koffi.load("user32.dll");
  const k = koffi.load("kernel32.dll");
  const g = koffi.load("gdi32.dll");
  koffi.struct("HD_RECT", { left: "int", top: "int", right: "int", bottom: "int" });
  koffi.struct("HD_POINT", { x: "int", y: "int" });
  const StartupInfo = koffi.struct("HD_STARTUPINFOW", { cb: "uint32", lpReserved: "str16", lpDesktop: "str16", lpTitle: "str16", dwX: "uint32", dwY: "uint32", dwXSize: "uint32", dwYSize: "uint32", dwXCountChars: "uint32", dwYCountChars: "uint32", dwFillAttribute: "uint32", dwFlags: "uint32", wShowWindow: "uint16", cbReserved2: "uint16", lpReserved2: "void *", hStdInput: "void *", hStdOutput: "void *", hStdError: "void *" });
  koffi.struct("HD_PROCESS_INFORMATION", { hProcess: "intptr", hThread: "intptr", dwProcessId: "uint32", dwThreadId: "uint32" });
  koffi.struct("HD_GUITHREADINFO", { cbSize: "uint32", flags: "uint32", hwndActive: "intptr", hwndFocus: "intptr", hwndCapture: "intptr", hwndMenuOwner: "intptr", hwndMoveSize: "intptr", hwndCaret: "intptr", rcCaret: "HD_RECT" });
  koffi.proto("bool __stdcall HdEnumProc(intptr hwnd, intptr lparam)");
  loaded = {
    koffi, StartupInfo,
    CreateDesktopW: u.func("intptr __stdcall CreateDesktopW(str16 name, void *device, void *mode, uint32 flags, uint32 access, void *sa)"),
    OpenDesktopW: u.func("intptr __stdcall OpenDesktopW(str16 name, uint32 flags, bool inherit, uint32 access)"),
    CloseDesktop: u.func("bool __stdcall CloseDesktop(intptr desktop)"),
    EnumDesktopWindows: u.func("bool __stdcall EnumDesktopWindows(intptr desktop, HdEnumProc *cb, intptr lparam)"),
    CreateProcessW: k.func("bool __stdcall CreateProcessW(str16 app, _Inout_ uint16 *cmd, void *pa, void *ta, bool inherit, uint32 flags, void *env, str16 cwd, HD_STARTUPINFOW *si, _Out_ HD_PROCESS_INFORMATION *pi)"),
    CloseHandle: k.func("bool __stdcall CloseHandle(intptr handle)"),
    IsWindowVisible: u.func("bool __stdcall IsWindowVisible(intptr hwnd)"),
    IsWindow: u.func("bool __stdcall IsWindow(intptr hwnd)"),
    GetWindowRect: u.func("bool __stdcall GetWindowRect(intptr hwnd, _Out_ HD_RECT *rect)"),
    GetWindowTextLengthW: u.func("int __stdcall GetWindowTextLengthW(intptr hwnd)"),
    GetWindowTextW: u.func("int __stdcall GetWindowTextW(intptr hwnd, void *text, int count)"),
    GetClassNameW: u.func("int __stdcall GetClassNameW(intptr hwnd, void *text, int count)"),
    GetWindowThreadProcessId: u.func("uint32 __stdcall GetWindowThreadProcessId(intptr hwnd, _Out_ uint32 *pid)"),
    EnumChildWindows: u.func("bool __stdcall EnumChildWindows(intptr parent, HdEnumProc *cb, intptr lparam)"),
    GetAncestor: u.func("intptr __stdcall GetAncestor(intptr hwnd, uint32 flags)"),
    AttachThreadInput: u.func("bool __stdcall AttachThreadInput(uint32 from, uint32 to, bool attach)"),
    GetKeyboardState: u.func("bool __stdcall GetKeyboardState(_Out_ uint8 *state)"),
    SetKeyboardState: u.func("bool __stdcall SetKeyboardState(uint8 *state)"),
    SendMessageTimeoutW: u.func("intptr __stdcall SendMessageTimeoutW(intptr hwnd, uint32 msg, uintptr w, intptr l, uint32 flags, uint32 timeout, _Out_ uintptr *result)"),
    GetCurrentThreadId: k.func("uint32 __stdcall GetCurrentThreadId()"),
    ChildWindowFromPointEx: u.func("intptr __stdcall ChildWindowFromPointEx(intptr parent, HD_POINT point, uint32 flags)"),
    GetGUIThreadInfo: u.func("bool __stdcall GetGUIThreadInfo(uint32 thread, _Inout_ HD_GUITHREADINFO *info)"),
    PostMessageW: u.func("bool __stdcall PostMessageW(intptr hwnd, uint32 msg, uintptr w, intptr l)"),
    GetDC: u.func("intptr __stdcall GetDC(intptr hwnd)"),
    ReleaseDC: u.func("int __stdcall ReleaseDC(intptr hwnd, intptr dc)"),
    PrintWindow: u.func("bool __stdcall PrintWindow(intptr hwnd, intptr dc, uint32 flags)"),
    CreateCompatibleDC: g.func("intptr __stdcall CreateCompatibleDC(intptr dc)"),
    CreateCompatibleBitmap: g.func("intptr __stdcall CreateCompatibleBitmap(intptr dc, int w, int h)"),
    SelectObject: g.func("intptr __stdcall SelectObject(intptr dc, intptr object)"),
    GetDIBits: g.func("int __stdcall GetDIBits(intptr dc, intptr bitmap, uint32 start, uint32 lines, void *bits, void *info, uint32 usage)"),
    DeleteObject: g.func("bool __stdcall DeleteObject(intptr object)"),
    DeleteDC: g.func("bool __stdcall DeleteDC(intptr dc)"),
    GetSystemMetrics: u.func("int __stdcall GetSystemMetrics(int index)"),
    SetThreadDesktop: u.func("bool __stdcall SetThreadDesktop(intptr desktop)"),
    GetThreadDesktop: u.func("intptr __stdcall GetThreadDesktop(uint32 thread)"),
    ShowWindow: u.func("bool __stdcall ShowWindow(intptr hwnd, int cmd)"),
    IsZoomed: u.func("bool __stdcall IsZoomed(intptr hwnd)"),
    IsIconic: u.func("bool __stdcall IsIconic(intptr hwnd)"),
    SetWindowPos: u.func("bool __stdcall SetWindowPos(intptr hwnd, intptr after, int x, int y, int w, int h, uint32 flags)")
  };
  return loaded;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const fail = (code: string, message: string): never => { throw new HelperError(code, message); };
const num = (p: Record<string, unknown>, key: string, fallback: number): number => (typeof p[key] === "number" ? Math.round(p[key] as number) : p[key] !== undefined && p[key] !== null && p[key] !== "" && Number.isFinite(Number(p[key])) ? Math.round(Number(p[key])) : fallback);
const lparam = (x: number, y: number): number => (((y & 0xffff) << 16) | (x & 0xffff)) | 0;

/** Keys with no character of their own go as key presses; letters and digits typed this way use WM_CHAR. */
const MOUSE: Record<string, [number, number, number]> = { left: [0x0201, 0x0202, 0x0001], right: [0x0204, 0x0205, 0x0002], middle: [0x0207, 0x0208, 0x0010] };

export interface HiddenDesktop {
  readonly name: string;
  /** Requests answered on the hidden desktop; the rest go to `helper`. */
  transport(helper: HelperTransport): HelperTransport;
  /** Starts a program on the hidden desktop. `command` is a full command line. */
  launch(command: string): { ok: true; pid: number } | { ok: false; reason: string };
  /** A picture of the active hidden window as PNG bytes, for the viewer. */
  frame(): { png: Buffer; title: string; hwnd: string; x: number; y: number; width: number; height: number } | undefined;
  close(): void;
}

/** Names this module gives hidden desktops; the viewer accepts only these. */
export const HIDDEN_DESKTOP_NAME = /^osseo-bg-\d{1,10}$/;

let desktopsMade = 0;

export function createHiddenDesktop(options: { name?: string; open?: boolean } = {}): HiddenDesktop {
  const api = load();
  // One desktop per session: a shared host serves several agents from one process, and each gets its own.
  const name = options.name ?? `osseo-bg-${process.pid * 1000 + (desktopsMade++ % 1000)}`;
  // GENERIC_ALL, so programs started there can use it. `open` attaches to one another process created (the viewer).
  const desktop = Number(options.open === true ? api.OpenDesktopW(name, 0, false, 0x10000000) : api.CreateDesktopW(name, null, null, 0, 0x10000000, null));
  if (desktop === 0) throw new HelperError("background_desktop_unavailable", options.open === true ? "The background desktop is not open." : "Windows did not create the hidden desktop for background placement.");
  let active = 0;
  let pastePending: string | undefined;
  let lastClicked = 0;
  const isInside = (child: number, top: number): boolean => Number(api.GetAncestor(child, 2)) === top || child === top;

  const text = (hwnd: number): string => {
    const length = Number(api.GetWindowTextLengthW(hwnd));
    if (length <= 0) return "";
    const buffer = Buffer.alloc((length + 1) * 2);
    const copied = Number(api.GetWindowTextW(hwnd, buffer, length + 1));
    return buffer.toString("utf16le", 0, Math.max(0, copied) * 2);
  };
  const className = (hwnd: number): string => {
    const buffer = Buffer.alloc(512);
    const copied = Number(api.GetClassNameW(hwnd, buffer, 256));
    return buffer.toString("utf16le", 0, Math.max(0, copied) * 2);
  };
  const rect = (hwnd: number): Rect => { const r: Rect = { left: 0, top: 0, right: 0, bottom: 0 }; api.GetWindowRect(hwnd, r); return r; };
  const pidOf = (hwnd: number): number => { const out = [0]; api.GetWindowThreadProcessId(hwnd, out); return out[0]!; };
  const threadOf = (hwnd: number): number => Number(api.GetWindowThreadProcessId(hwnd, [0]));

  /** Visible titled top-level windows, front first (the order Windows enumerates them in). */
  const windows = (): number[] => {
    const found: number[] = [];
    api.EnumDesktopWindows(desktop, (hwnd: number) => {
      if (api.IsWindowVisible(hwnd) === true && Number(api.GetWindowTextLengthW(hwnd)) > 0 && !className(hwnd).startsWith("UAC_")) found.push(Number(hwnd));
      return true;
    }, 0);
    return found;
  };
  const record = (hwnd: number): Record<string, unknown> | null => {
    if (hwnd === 0 || api.IsWindow(hwnd) !== true) return null;
    const r = rect(hwnd);
    return { hwnd: String(hwnd), title: text(hwnd), pid: pidOf(hwnd), process: "", x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, minimized: false };
  };
  /**
   * A key combination on the hidden desktop. A posted key carries no Ctrl, Alt or Shift: the app reads them from
   * its keyboard state. This thread joins the hidden desktop for the call (AttachThreadInput works only between
   * threads of one desktop), shares the app's keyboard state, marks the modifiers down, posts the keys, waits for
   * the app to read them, then puts the state, the attachment and its own desktop back. All of it runs without
   * yielding, so nothing else in this process runs on the hidden desktop meanwhile. False when Windows refuses.
   */
  const pressWithModifiers = (target: number, modifiers: number[], keys: number[], repeat: number): boolean => {
    const me = Number(api.GetCurrentThreadId());
    const own = Number(api.GetThreadDesktop(me));
    if (own === 0 || api.SetThreadDesktop(desktop) !== true) return false;
    const other = threadOf(target);
    let attached = false;
    try {
      attached = api.AttachThreadInput(me, other, true) === true;
      if (!attached) return false;
      const saved = Buffer.alloc(256);
      api.GetKeyboardState(saved);
      const state = Buffer.from(saved);
      const SIDE: Record<number, number> = { 0x10: 0xa0, 0x11: 0xa2, 0x12: 0xa4, 0x5b: 0x5b };
      for (const vk of modifiers) { state[vk] = 0x80; state[SIDE[vk]!] = 0x80; }
      const alt = modifiers.includes(0x12) && !modifiers.includes(0x11);
      const down = alt ? 0x0104 : 0x0100;
      const up = alt ? 0x0105 : 0x0101;
      const context = alt ? 0x20000000 : 0;
      const wait = new Int32Array(new SharedArrayBuffer(4));
      try {
        api.SetKeyboardState(state);
        for (let round = 0; round < repeat; round += 1) {
          for (const vk of keys) {
            api.PostMessageW(target, down, vk, (1 | context) | 0);
            api.PostMessageW(target, up, vk, (0xc0000001 | context) | 0);
          }
        }
        // The app reads posted keys from its queue a moment later, with the shared state still showing the modifiers.
        Atomics.wait(wait, 0, 0, 150 + 30 * repeat * keys.length);
      } finally {
        api.SetKeyboardState(saved);
      }
      return true;
    } finally {
      if (attached) api.AttachThreadInput(me, other, false);
      api.SetThreadDesktop(own);
    }
  };

  /** Win+Up/Down/Left/Right, Win+D and Win+M on the hidden desktop's windows; undefined for other keys. */
  const windowShortcut = (keys: number[]): { sent: number; window: string } | undefined => {
    if (keys.length !== 1) return undefined;
    const key = keys[0]!;
    if (key === 0x44 || key === 0x4d) {
      for (const hwnd of windows()) api.ShowWindow(hwnd, 6);
      return { sent: 1, window: "all minimized" };
    }
    const top = activeWindow();
    if (top === 0) return undefined;
    const width = Number(api.GetSystemMetrics(0));
    const height = Number(api.GetSystemMetrics(1));
    switch (key) {
      case 0x26: api.ShowWindow(top, api.IsIconic(top) === true ? 9 : 3); return { sent: 1, window: "maximized" };
      case 0x28: api.ShowWindow(top, api.IsZoomed(top) === true ? 9 : 6); return { sent: 1, window: "restored or minimized" };
      case 0x25: api.ShowWindow(top, 9); api.SetWindowPos(top, 0, 0, 0, Math.floor(width / 2), height, 0x0004 | 0x0040); return { sent: 1, window: "left half" };
      case 0x27: api.ShowWindow(top, 9); api.SetWindowPos(top, 0, Math.floor(width / 2), 0, width - Math.floor(width / 2), height, 0x0004 | 0x0040); return { sent: 1, window: "right half" };
      default: return undefined;
    }
  };

  const seen = new Set<number>();
  const activeWindow = (): number => {
    const list = windows();
    // A window that just opened is in front, as a new window is on a real screen.
    const fresh = list.find((hwnd) => !seen.has(hwnd));
    for (const hwnd of list) seen.add(hwnd);
    if (fresh !== undefined) active = fresh;
    if (active !== 0 && list.includes(active)) return active;
    active = list[0] ?? 0;
    return active;
  };
  const owns = (hwnd: number): boolean => windows().includes(hwnd);

  /** The deepest child under a screen point, and the point in that child's own coordinates. */
  const targetAt = (x: number, y: number): { hwnd: number; cx: number; cy: number } => {
    const top = windows().find((hwnd) => { const r = rect(hwnd); return x >= r.left && x < r.right && y >= r.top && y < r.bottom; });
    if (top === undefined) return fail("background_no_window", "No hidden window is at that point.");
    active = top;
    let hwnd = top;
    for (let depth = 0; depth < 12; depth += 1) {
      const r = rect(hwnd);
      // CWP_SKIPINVISIBLE | CWP_SKIPTRANSPARENT; the point is relative to the parent's client area, approximated by its rectangle.
      const child = Number(api.ChildWindowFromPointEx(hwnd, { x: x - r.left, y: y - r.top }, 0x0005));
      if (child === 0 || child === hwnd) break;
      hwnd = child;
    }
    const r = rect(hwnd);
    return { hwnd, cx: x - r.left, cy: y - r.top };
  };
  /** The control that has the keyboard focus inside the active hidden window. */
  const focusTarget = (): number => {
    const top = activeWindow();
    if (top === 0) return fail("background_no_window", "No hidden window is open; open an app first.");
    const info = { cbSize: 72, flags: 0, hwndActive: 0, hwndFocus: 0, hwndCapture: 0, hwndMenuOwner: 0, hwndMoveSize: 0, hwndCaret: 0, rcCaret: { left: 0, top: 0, right: 0, bottom: 0 } };
    if (api.GetGUIThreadInfo(threadOf(top), info) === true && info.hwndFocus !== 0 && info.hwndFocus !== top) return Number(info.hwndFocus);
    // Windows often reports no focus inside a hidden window: the last control the agent clicked, else its first text box.
    if (lastClicked !== 0 && api.IsWindow(lastClicked) === true && isInside(lastClicked, top)) return lastClicked;
    // A real edit control first (Edit, RichEdit...); a container named "...TextBox" only holds one.
    let edit = 0;
    let other = 0;
    api.EnumChildWindows(top, (child: number) => {
      if (api.IsWindowVisible(child) !== true) return true;
      const name = className(child);
      if (edit === 0 && /^(edit|richedit)/i.test(name)) edit = Number(child);
      else if (other === 0 && /document|textarea/i.test(name)) other = Number(child);
      return edit === 0;
    }, 0);
    return edit !== 0 ? edit : other !== 0 ? other : top;
  };

  const capture = (hwnd: number): { pixels: Buffer; width: number; height: number; x: number; y: number } => {
    const r = rect(hwnd);
    const width = r.right - r.left;
    const height = r.bottom - r.top;
    if (width <= 0 || height <= 0) return fail("empty_capture", "The hidden window has no size.");
    const screen = Number(api.GetDC(0));
    const memory = Number(api.CreateCompatibleDC(screen));
    const bitmap = Number(api.CreateCompatibleBitmap(screen, width, height));
    const previous = Number(api.SelectObject(memory, bitmap));
    try {
      // PW_RENDERFULLCONTENT: also windows drawn by the GPU (browsers).
      if (api.PrintWindow(hwnd, memory, 2) !== true) fail("capture_failed", "The hidden window could not be pictured.");
      api.SelectObject(memory, previous);
      const info = Buffer.alloc(44);
      info.writeUInt32LE(40, 0); info.writeInt32LE(width, 4); info.writeInt32LE(-height, 8); info.writeUInt16LE(1, 12); info.writeUInt16LE(32, 14);
      const pixels = Buffer.alloc(width * height * 4);
      api.GetDIBits(memory, bitmap, 0, height, pixels, info, 0);
      return { pixels, width, height, x: r.left, y: r.top };
    } finally {
      api.DeleteObject(bitmap); api.DeleteDC(memory); api.ReleaseDC(0, screen);
    }
  };

  const typeChars = async (target: number, value: string): Promise<void> => {
    for (const character of value) {
      for (const unit of Buffer.from(character, "utf16le").length > 2 ? [...character].flatMap((c) => [c.charCodeAt(0), c.charCodeAt(1)]) : [character.charCodeAt(0)]) {
        api.PostMessageW(target, 0x0102, unit === 10 ? 13 : unit, 1);
      }
      await sleep(4);
    }
  };

  async function answer(method: string, p: Record<string, unknown>, helper: HelperTransport, timeoutMs?: number): Promise<unknown> {
    switch (method) {
      case "ping": return { protocol: 1, os: "Windows (background desktop)", elevated: false };
      case "windows.list": {
        const limit = num(p, "limit", 50);
        const list = windows();
        return { windows: list.slice(0, limit).map(record).filter((item) => item !== null), truncated: list.length > limit };
      }
      case "window.active": return record(activeWindow());
      case "window.focus": {
        const hwnd = Number(p.hwnd);
        if (!owns(hwnd)) fail("window_gone", "That window is not on the background desktop.");
        const previous = record(activeWindow());
        // An explicit focus wins over "the newest window is in front".
        for (const other of windows()) seen.add(other);
        active = hwnd;
        return { focused: true, previous, window: record(hwnd) };
      }
      case "screen.geometry": {
        const top = activeWindow();
        if (top === 0) return { x: 0, y: 0, width: Number(api.GetSystemMetrics(0)), height: Number(api.GetSystemMetrics(1)) };
        const r = rect(top);
        return { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top };
      }
      case "screenshot": {
        const hwnd = p.hwnd !== undefined && p.hwnd !== null && p.hwnd !== "" ? Number(p.hwnd) : activeWindow();
        if (hwnd === 0) fail("background_no_window", "No hidden window is open; open an app first.");
        const shot = capture(hwnd);
        // A region inside the window, as on the real screen.
        let { pixels, width, height } = shot;
        let { x, y } = shot;
        const region = p.region as Record<string, unknown> | undefined;
        if (region !== undefined && region !== null) {
          const rx = Math.max(0, num(region, "x", 0)); const ry = Math.max(0, num(region, "y", 0));
          const rw = Math.min(width - rx, num(region, "width", width)); const rh = Math.min(height - ry, num(region, "height", height));
          if (rw <= 0 || rh <= 0) fail("empty_capture", "The area to capture is empty.");
          const cut = Buffer.alloc(rw * rh * 4);
          for (let row = 0; row < rh; row += 1) pixels.copy(cut, row * rw * 4, ((ry + row) * width + rx) * 4, ((ry + row) * width + rx + rw) * 4);
          pixels = cut; width = rw; height = rh; x += rx; y += ry;
        }
        let bytes = encodePng(pixels, width, height);
        if (p.format === "jpeg") {
          // Same route as the real screen: the saved PNG through the helper's JPEG conversion.
          const dir = await mkdtemp(path.join(os.tmpdir(), "osseo-bg-shot-"));
          try {
            await writeFile(path.join(dir, "shot.png"), bytes);
            await helper.request("image.jpeg", { input: path.join(dir, "shot.png"), output: path.join(dir, "shot.jpg"), maxWidth: width }, 30_000);
            bytes = await readFile(path.join(dir, "shot.jpg"));
          } finally { await rm(dir, { recursive: true, force: true }); }
        }
        return { data: bytes.toString("base64"), width, height, originX: x, originY: y, captureWidth: width, captureHeight: height };
      }
      case "input.move": {
        const { hwnd, cx, cy } = targetAt(num(p, "x", 0), num(p, "y", 0));
        api.PostMessageW(hwnd, 0x0200, 0, lparam(cx, cy));
        return { x: num(p, "x", 0), y: num(p, "y", 0) };
      }
      case "input.click": {
        const x = num(p, "x", 0); const y = num(p, "y", 0);
        const { hwnd, cx, cy } = targetAt(x, y);
        lastClicked = hwnd;
        const [down, up, held] = MOUSE[String(p.button ?? "left")] ?? MOUSE.left!;
        const count = Math.max(1, Math.min(3, num(p, "count", 1)));
        api.PostMessageW(hwnd, 0x0200, 0, lparam(cx, cy));
        await sleep(30);
        for (let i = 0; i < count; i += 1) {
          // The second press of a double click is a double-click message.
          api.PostMessageW(hwnd, i === 1 && down === 0x0201 ? 0x0203 : down, held, lparam(cx, cy));
          await sleep(40);
          api.PostMessageW(hwnd, up, 0, lparam(cx, cy));
          if (i + 1 < count) await sleep(60);
        }
        return { x, y };
      }
      case "input.scroll": {
        const x = num(p, "x", Number.NaN); const y = num(p, "y", Number.NaN);
        const top = activeWindow();
        const r = rect(top);
        const sx = Number.isNaN(x) ? Math.round((r.left + r.right) / 2) : x;
        const sy = Number.isNaN(y) ? Math.round((r.top + r.bottom) / 2) : y;
        const { hwnd } = targetAt(sx, sy);
        const vertical = num(p, "vertical", 0);
        const horizontal = num(p, "horizontal", 0);
        // Wheel messages carry screen coordinates; one notch at a time, as a mouse sends them.
        for (let i = 0; i < Math.abs(vertical); i += 1) { api.PostMessageW(hwnd, 0x020a, ((Math.sign(vertical) * 120) & 0xffff) << 16, lparam(sx, sy)); await sleep(30); }
        for (let i = 0; i < Math.abs(horizontal); i += 1) { api.PostMessageW(hwnd, 0x020e, ((Math.sign(horizontal) * 120) & 0xffff) << 16, lparam(sx, sy)); await sleep(30); }
        return { vertical, horizontal };
      }
      case "input.drag": {
        const x1 = num(p, "x1", 0); const y1 = num(p, "y1", 0); const x2 = num(p, "x2", 0); const y2 = num(p, "y2", 0);
        const start = targetAt(x1, y1);
        const r = rect(start.hwnd);
        api.PostMessageW(start.hwnd, 0x0201, 1, lparam(start.cx, start.cy));
        const steps = 8;
        for (let i = 1; i <= steps; i += 1) {
          api.PostMessageW(start.hwnd, 0x0200, 1, lparam(Math.round(x1 + ((x2 - x1) * i) / steps) - r.left, Math.round(y1 + ((y2 - y1) * i) / steps) - r.top));
          await sleep(25);
        }
        api.PostMessageW(start.hwnd, 0x0202, 0, lparam(x2 - r.left, y2 - r.top));
        return { x: x2, y: y2 };
      }
      case "input.keys": {
        const vks = Array.isArray(p.vks) ? p.vks.map((vk) => Number(vk)) : [];
        if (vks.length === 0) fail("bad_keys", "No keys were given.");
        const target = focusTarget();
        // The adapter pastes text with Ctrl+V; a posted key has no Ctrl, so type what it put on the clipboard.
        if (vks.length === 2 && vks[0] === 0x11 && vks[1] === 0x56 && pastePending !== undefined) {
          await typeChars(target, pastePending);
          pastePending = undefined;
          return { sent: 1 };
        }
        const repeat = Math.max(1, Math.min(50, num(p, "repeat", 1)));
        const modifiers = vks.filter((vk) => vk === 0x10 || vk === 0x11 || vk === 0x12 || vk === 0x5b);
        const keys = vks.filter((vk) => vk !== 0x10 && vk !== 0x11 && vk !== 0x12 && vk !== 0x5b);
        if (vks.includes(0x5b)) {
          // The hidden desktop has no Start menu or taskbar. The window shortcuts act on its windows directly, as the
          // shell does on the person's screen; any other Windows-key combination goes to the app with the key held.
          const handled = windowShortcut(keys);
          if (handled !== undefined) return handled;
          if (keys.length === 0) return { sent: 0, note: "The background desktop has no Start menu." };
          if (pressWithModifiers(focusTarget(), modifiers, keys, Math.max(1, Math.min(50, num(p, "repeat", 1))))) return { sent: 1 };
          fail("background_shortcut_unsupported", "Windows did not let Osseo hold the Windows key for that app.");
        }
        if (modifiers.length > 0 && keys.length > 0 && pressWithModifiers(target, modifiers, keys, repeat)) return { sent: repeat };
        if (modifiers.length > 0 && keys.length > 0) {
          // A posted key carries no Ctrl, Alt or Shift, and a thread on the hidden desktop cannot share keyboard state
          // with this one (AttachThreadInput fails across desktops). The common edit shortcuts become the edit
          // control's own messages; anything else is refused rather than sent as a plain key.
          const EDIT: Record<number, [number, number, number]> = { 0x41: [0x00b1, 0, -1], 0x43: [0x0301, 0, 0], 0x58: [0x0300, 0, 0], 0x5a: [0x0304, 0, 0] };
          const edit = modifiers.length === 1 && modifiers[0] === 0x11 && keys.length === 1 ? EDIT[keys[0]!] : undefined;
          if (edit === undefined) fail("background_shortcut_unsupported", "On the background desktop only Ctrl+A, Ctrl+C, Ctrl+X, Ctrl+V and Ctrl+Z reach the app. Use single keys, or click the menu item.");
          const [message, wParam, lParam] = edit!;
          for (let round = 0; round < repeat; round += 1) api.SendMessageTimeoutW(target, message, wParam, lParam, 0x0002, 500, [0]);
          return { sent: repeat };
        }
        for (let round = 0; round < repeat; round += 1) {
          for (const vk of keys) { api.PostMessageW(target, 0x0100, vk, 1); await sleep(15); api.PostMessageW(target, 0x0101, vk, 0xc0000001 | 0); }
          if (round + 1 < repeat) await sleep(20);
        }
        return { sent: repeat };
      }
      case "clipboard.set": {
        // The adapter puts text there only to paste it; keep it for the paste instead of touching the person's clipboard.
        pastePending = String(p.text ?? "");
        return { length: pastePending.length };
      }
      case "clipboard.get": return { text: pastePending ?? null };
      // The person cannot use the hidden desktop, so the agent never has to wait for them there.
      case "idle": return { idleMs: 2 ** 31 };
      case "pointer.state": return { x: 0, y: 0, down: false };
      default:
        if (method.startsWith("uia.")) {
          // The helper reads controls on this desktop by joining it for the call; it is told which window, since
          // it cannot find the hidden desktop's windows by process or by point from its own desktop.
          const request: Record<string, unknown> = { ...p, desktop: name };
          if (request.hwnd === undefined && request.elementId === undefined && method !== "uia.textAtPoint") {
            const wanted = Number(request.pid ?? 0);
            const hwnd = wanted > 0 ? windows().find((candidate) => pidOf(candidate) === wanted) : activeWindow();
            if (hwnd === undefined || hwnd === 0) return fail("window_gone", "No window of that app is open on the background desktop.");
            request.hwnd = String(hwnd);
            delete request.pid;
          }
          return await helper.request(method, request, timeoutMs);
        }
        return await helper.request(method, p, timeoutMs);
    }
  }

  return {
    name,
    transport(helper: HelperTransport): HelperTransport {
      return {
        request: async <T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> => (await answer(method, params, helper, timeoutMs)) as T,
        close: () => helper.close()
      };
    },
    launch(command: string) {
      const info = { cb: api.koffi.sizeof(api.StartupInfo), lpDesktop: name, dwFlags: 0x0001, wShowWindow: 1 };
      const process = { hProcess: 0, hThread: 0, dwProcessId: 0, dwThreadId: 0 };
      const line = Buffer.from(`${command}\0`, "utf16le");
      if (api.CreateProcessW(null, line, null, null, false, 0, null, null, info, process) !== true) return { ok: false, reason: "Windows could not start the program on the background desktop." };
      api.CloseHandle(process.hThread);
      api.CloseHandle(process.hProcess);
      return { ok: true, pid: process.dwProcessId };
    },
    frame() {
      const top = activeWindow();
      if (top === 0) return undefined;
      const shot = capture(top);
      return { png: encodePng(shot.pixels, shot.width, shot.height), title: text(top), hwnd: String(top), x: shot.x, y: shot.y, width: shot.width, height: shot.height };
    },
    close() { api.CloseDesktop(desktop); }
  };
}

/** The command line for an app name: a path or a name Windows finds on PATH, quoted when it has spaces. */
export function launchCommand(executable: string, args: string[] = []): string {
  const quote = (value: string): string => (/[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value);
  return [quote(path.win32.normalize(executable)), ...args.map(quote)].join(" ");
}
