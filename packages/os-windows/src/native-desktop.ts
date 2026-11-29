import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { HelperError, type HelperTransport } from "./helper.js";

/*
 * The Windows desktop, called directly from this Node process through koffi (a foreign function interface).
 *
 * Window listing and focus, screen capture (GDI BitBlt), mouse and keyboard input, the clipboard, the pointer and
 * idle time run here. They used to run in the PowerShell helper, where Defender's script scan refused the whole
 * helper (HackTool:PowerShell/EmpireGetScreenshot.C, matched on its screen capture code). Nothing is hidden: these
 * are the same calls, made from Osseo's own process, with the same rules (input to an administrator window is
 * refused). UI Automation, OCR and the JPEG conversion stay in the PowerShell helper and reach it as before.
 *
 * Request and reply shapes are the helper's, so createWindowsDesktop works unchanged on either transport.
 */

export const NATIVE_METHODS = new Set(["ping", "windows.list", "window.active", "window.focus", "screenshot", "screen.geometry", "input.move", "input.click", "input.scroll", "input.drag", "input.keys", "clipboard.get", "clipboard.set", "idle", "pointer.state"]);

type Params = Record<string, unknown>;
type Fn = (...args: unknown[]) => unknown;

interface Rect { left: number; top: number; right: number; bottom: number }

interface Api {
  koffi: { decode: (pointer: unknown, type: string, length?: number) => unknown };
  EnumWindows: Fn; IsWindowVisible: Fn; IsWindow: Fn; IsIconic: Fn; GetWindowTextLengthW: Fn; GetWindowTextW: Fn;
  GetWindowThreadProcessId: Fn; GetForegroundWindow: Fn; SetForegroundWindow: Fn; ShowWindow: Fn; GetWindowRect: Fn;
  AttachThreadInput: Fn; SetCursorPos: Fn; GetCursorPos: Fn; GetAsyncKeyState: Fn; keybd_event: Fn; mouse_event: Fn;
  MapVirtualKeyW: Fn; GetLastInputInfo: Fn; WindowFromPoint: Fn; GetAncestor: Fn; GetSystemMetrics: Fn;
  SetProcessDPIAware: Fn; GetDC: Fn; ReleaseDC: Fn; OpenClipboard: Fn; CloseClipboard: Fn; EmptyClipboard: Fn;
  IsClipboardFormatAvailable: Fn; GetClipboardData: Fn; SetClipboardData: Fn;
  CreateCompatibleDC: Fn; CreateCompatibleBitmap: Fn; SelectObject: Fn; BitBlt: Fn; GetDIBits: Fn; DeleteObject: Fn; DeleteDC: Fn;
  DwmGetWindowAttributeRect: Fn; DwmGetWindowAttributeInt: Fn;
  GetCurrentThreadId: Fn; GetTickCount64: Fn; OpenProcess: Fn; CloseHandle: Fn; QueryFullProcessImageNameW: Fn;
  GlobalAlloc: Fn; GlobalLock: Fn; GlobalUnlock: Fn; GlobalFree: Fn; CopyToGlobal: Fn;
  OpenProcessToken: Fn; GetTokenInformation: Fn;
}

let loaded: Api | undefined;

function load(): Api {
  if (loaded !== undefined) return loaded;
  const koffi = createRequire(import.meta.url)("koffi") as {
    load: (name: string) => { func: (signature: string) => Fn };
    struct: (name: string, fields: Record<string, string>) => unknown;
    proto: (signature: string) => unknown;
    decode: (pointer: unknown, type: string, length?: number) => unknown;
  };
  koffi.struct("RECT", { left: "int", top: "int", right: "int", bottom: "int" });
  koffi.struct("POINT", { x: "int", y: "int" });
  koffi.struct("LASTINPUTINFO", { cbSize: "uint32", dwTime: "uint32" });
  koffi.proto("bool __stdcall OsseoEnumProc(intptr hwnd, intptr lparam)");
  const user32 = koffi.load("user32.dll");
  const gdi32 = koffi.load("gdi32.dll");
  const kernel32 = koffi.load("kernel32.dll");
  const advapi32 = koffi.load("advapi32.dll");
  const dwmapi = koffi.load("dwmapi.dll");
  const api: Api = {
    koffi,
    EnumWindows: user32.func("bool __stdcall EnumWindows(OsseoEnumProc *cb, intptr lparam)"),
    IsWindowVisible: user32.func("bool __stdcall IsWindowVisible(intptr hwnd)"),
    IsWindow: user32.func("bool __stdcall IsWindow(intptr hwnd)"),
    IsIconic: user32.func("bool __stdcall IsIconic(intptr hwnd)"),
    GetWindowTextLengthW: user32.func("int __stdcall GetWindowTextLengthW(intptr hwnd)"),
    GetWindowTextW: user32.func("int __stdcall GetWindowTextW(intptr hwnd, void *text, int count)"),
    GetWindowThreadProcessId: user32.func("uint32 __stdcall GetWindowThreadProcessId(intptr hwnd, _Out_ uint32 *pid)"),
    GetForegroundWindow: user32.func("intptr __stdcall GetForegroundWindow()"),
    SetForegroundWindow: user32.func("bool __stdcall SetForegroundWindow(intptr hwnd)"),
    ShowWindow: user32.func("bool __stdcall ShowWindow(intptr hwnd, int cmd)"),
    GetWindowRect: user32.func("bool __stdcall GetWindowRect(intptr hwnd, _Out_ RECT *rect)"),
    AttachThreadInput: user32.func("bool __stdcall AttachThreadInput(uint32 from, uint32 to, bool attach)"),
    SetCursorPos: user32.func("bool __stdcall SetCursorPos(int x, int y)"),
    GetCursorPos: user32.func("bool __stdcall GetCursorPos(_Out_ POINT *point)"),
    GetAsyncKeyState: user32.func("int16 __stdcall GetAsyncKeyState(int vk)"),
    keybd_event: user32.func("void __stdcall keybd_event(uint8 vk, uint8 scan, uint32 flags, uintptr extra)"),
    mouse_event: user32.func("void __stdcall mouse_event(uint32 flags, int dx, int dy, uint32 data, uintptr extra)"),
    MapVirtualKeyW: user32.func("uint32 __stdcall MapVirtualKeyW(uint32 code, uint32 type)"),
    GetLastInputInfo: user32.func("bool __stdcall GetLastInputInfo(_Inout_ LASTINPUTINFO *info)"),
    WindowFromPoint: user32.func("intptr __stdcall WindowFromPoint(POINT point)"),
    GetAncestor: user32.func("intptr __stdcall GetAncestor(intptr hwnd, uint32 flags)"),
    GetSystemMetrics: user32.func("int __stdcall GetSystemMetrics(int index)"),
    SetProcessDPIAware: user32.func("bool __stdcall SetProcessDPIAware()"),
    GetDC: user32.func("intptr __stdcall GetDC(intptr hwnd)"),
    ReleaseDC: user32.func("int __stdcall ReleaseDC(intptr hwnd, intptr dc)"),
    OpenClipboard: user32.func("bool __stdcall OpenClipboard(intptr owner)"),
    CloseClipboard: user32.func("bool __stdcall CloseClipboard()"),
    EmptyClipboard: user32.func("bool __stdcall EmptyClipboard()"),
    IsClipboardFormatAvailable: user32.func("bool __stdcall IsClipboardFormatAvailable(uint32 format)"),
    GetClipboardData: user32.func("intptr __stdcall GetClipboardData(uint32 format)"),
    SetClipboardData: user32.func("intptr __stdcall SetClipboardData(uint32 format, intptr memory)"),
    CreateCompatibleDC: gdi32.func("intptr __stdcall CreateCompatibleDC(intptr dc)"),
    CreateCompatibleBitmap: gdi32.func("intptr __stdcall CreateCompatibleBitmap(intptr dc, int width, int height)"),
    SelectObject: gdi32.func("intptr __stdcall SelectObject(intptr dc, intptr object)"),
    BitBlt: gdi32.func("bool __stdcall BitBlt(intptr dest, int x, int y, int width, int height, intptr source, int sx, int sy, uint32 op)"),
    GetDIBits: gdi32.func("int __stdcall GetDIBits(intptr dc, intptr bitmap, uint32 start, uint32 lines, void *bits, void *info, uint32 usage)"),
    DeleteObject: gdi32.func("bool __stdcall DeleteObject(intptr object)"),
    DeleteDC: gdi32.func("bool __stdcall DeleteDC(intptr dc)"),
    DwmGetWindowAttributeRect: dwmapi.func("int __stdcall DwmGetWindowAttribute(intptr hwnd, uint32 attribute, _Out_ RECT *value, uint32 size)"),
    DwmGetWindowAttributeInt: dwmapi.func("int __stdcall DwmGetWindowAttribute(intptr hwnd, uint32 attribute, _Out_ int *value, uint32 size)"),
    GetCurrentThreadId: kernel32.func("uint32 __stdcall GetCurrentThreadId()"),
    GetTickCount64: kernel32.func("uint64 __stdcall GetTickCount64()"),
    OpenProcess: kernel32.func("intptr __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)"),
    CloseHandle: kernel32.func("bool __stdcall CloseHandle(intptr handle)"),
    QueryFullProcessImageNameW: kernel32.func("bool __stdcall QueryFullProcessImageNameW(intptr process, uint32 flags, void *name, _Inout_ uint32 *size)"),
    GlobalAlloc: kernel32.func("intptr __stdcall GlobalAlloc(uint32 flags, uintptr bytes)"),
    GlobalLock: kernel32.func("void * __stdcall GlobalLock(intptr memory)"),
    GlobalUnlock: kernel32.func("bool __stdcall GlobalUnlock(intptr memory)"),
    GlobalFree: kernel32.func("intptr __stdcall GlobalFree(intptr memory)"),
    CopyToGlobal: kernel32.func("void __stdcall RtlMoveMemory(void *dest, const void *source, uintptr bytes)"),
    OpenProcessToken: advapi32.func("bool __stdcall OpenProcessToken(intptr process, uint32 access, _Out_ intptr *token)"),
    GetTokenInformation: advapi32.func("bool __stdcall GetTokenInformation(intptr token, int kind, _Out_ uint32 *value, uint32 size, _Out_ uint32 *returned)")
  };
  // Physical pixels, as the helper used: screen coordinates and pictures then agree on scaled displays.
  api.SetProcessDPIAware();
  loaded = api;
  return api;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const fail = (code: string, message: string): never => { throw new HelperError(code, message); };
const num = (p: Params, key: string, fallback: number): number => (typeof p[key] === "number" ? Math.round(p[key] as number) : typeof p[key] === "string" && p[key] !== "" && Number.isFinite(Number(p[key])) ? Math.round(Number(p[key])) : fallback);
const str = (p: Params, key: string, fallback: string): string => (p[key] === undefined || p[key] === null ? fallback : String(p[key]));

function hwndParam(p: Params): number {
  const value = Number(str(p, "hwnd", ""));
  if (!Number.isInteger(value) || value === 0) fail("bad_window", "A window handle is required.");
  return value;
}

function windowText(api: Api, hwnd: number): string {
  const length = Number(api.GetWindowTextLengthW(hwnd));
  if (length <= 0) return "";
  const buffer = Buffer.alloc((length + 1) * 2);
  const copied = Number(api.GetWindowTextW(hwnd, buffer, length + 1));
  return buffer.toString("utf16le", 0, Math.max(0, copied) * 2);
}

function processIdOf(api: Api, hwnd: number): number {
  const out = [0];
  api.GetWindowThreadProcessId(hwnd, out);
  return out[0]!;
}

const nameCache = new Map<number, string>();
function processName(api: Api, pid: number): string {
  const known = nameCache.get(pid);
  if (known !== undefined) return known;
  let name = "";
  const process = Number(api.OpenProcess(0x1000, false, pid));
  if (process !== 0) {
    try {
      const buffer = Buffer.alloc(2048);
      const size = [1024];
      if (api.QueryFullProcessImageNameW(process, 0, buffer, size) === true) name = path.win32.basename(buffer.toString("utf16le", 0, size[0]! * 2)).replace(/\.exe$/i, "");
    } finally { api.CloseHandle(process); }
  }
  if (nameCache.size > 500) nameCache.clear();
  nameCache.set(pid, name);
  return name;
}

/** The visible frame (the DWM extended frame, without the invisible resize border), or the GetWindowRect frame. */
function frameRect(api: Api, hwnd: number): Rect {
  const rect: Rect = { left: 0, top: 0, right: 0, bottom: 0 };
  if (Number(api.DwmGetWindowAttributeRect(hwnd, 9, rect, 16)) !== 0) api.GetWindowRect(hwnd, rect);
  return rect;
}

function cloaked(api: Api, hwnd: number): boolean {
  const out = [0];
  return Number(api.DwmGetWindowAttributeInt(hwnd, 14, out, 4)) === 0 && out[0] !== 0;
}

/** True when the process runs as administrator; also when it cannot be inspected (the safe side). */
function elevated(api: Api, pid: number): boolean {
  const process = Number(api.OpenProcess(0x1000, false, pid));
  if (process === 0) return true;
  try {
    const token = [0];
    if (api.OpenProcessToken(process, 8, token) !== true) return true;
    try {
      const value = [0];
      const returned = [0];
      if (api.GetTokenInformation(token[0], 20, value, 4, returned) !== true) return true;
      return value[0] !== 0;
    } finally { api.CloseHandle(token[0]); }
  } finally { api.CloseHandle(process); }
}

function windowRecord(api: Api, hwnd: number): Record<string, unknown> | null {
  if (hwnd === 0 || api.IsWindow(hwnd) !== true) return null;
  const pid = processIdOf(api, hwnd);
  const rect = frameRect(api, hwnd);
  return {
    hwnd: String(hwnd), title: windowText(api, hwnd), pid, process: processName(api, pid),
    x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top, minimized: api.IsIconic(hwnd) === true
  };
}

export interface CaptureArea { x: number; y: number; width: number; height: number }

function intersect(a: CaptureArea, b: CaptureArea): CaptureArea {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return { x, y, width: Math.min(a.x + a.width, b.x + b.width) - x, height: Math.min(a.y + a.height, b.y + b.height) - y };
}

/** Top-down BGRA pixels of one screen area. Layered windows are left out, as Graphics.CopyFromScreen did. */
function captureBgra(api: Api, area: CaptureArea): Buffer {
  const screen = Number(api.GetDC(0));
  if (screen === 0) fail("capture_failed", "Windows gave no screen to capture.");
  const memory = Number(api.CreateCompatibleDC(screen));
  const bitmap = Number(api.CreateCompatibleBitmap(screen, area.width, area.height));
  const previous = Number(api.SelectObject(memory, bitmap));
  try {
    if (api.BitBlt(memory, 0, 0, area.width, area.height, screen, area.x, area.y, 0x00cc0020) !== true) fail("capture_failed", "The screen could not be copied.");
    const info = Buffer.alloc(44);
    info.writeUInt32LE(40, 0);
    info.writeInt32LE(area.width, 4);
    info.writeInt32LE(-area.height, 8);
    info.writeUInt16LE(1, 12);
    info.writeUInt16LE(32, 14);
    const pixels = Buffer.alloc(area.width * area.height * 4);
    api.SelectObject(memory, previous);
    if (Number(api.GetDIBits(memory, bitmap, 0, area.height, pixels, info, 0)) !== area.height) fail("capture_failed", "The screen pixels could not be read.");
    return pixels;
  } finally {
    api.DeleteObject(bitmap);
    api.DeleteDC(memory);
    api.ReleaseDC(0, screen);
  }
}

/** Box-filter downscale of BGRA pixels. */
export function shrinkBgra(pixels: Buffer, width: number, height: number, newWidth: number, newHeight: number): Buffer {
  const out = Buffer.alloc(newWidth * newHeight * 4);
  for (let y = 0; y < newHeight; y += 1) {
    const y0 = Math.floor((y * height) / newHeight);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / newHeight));
    for (let x = 0; x < newWidth; x += 1) {
      const x0 = Math.floor((x * width) / newWidth);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / newWidth));
      let b = 0; let g = 0; let r = 0; let n = 0;
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) {
          const at = (sy * width + sx) * 4;
          b += pixels[at]!; g += pixels[at + 1]!; r += pixels[at + 2]!; n += 1;
        }
      }
      const to = (y * newWidth + x) * 4;
      out[to] = Math.round(b / n); out[to + 1] = Math.round(g / n); out[to + 2] = Math.round(r / n); out[to + 3] = 255;
    }
  }
  return out;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = -1;
  for (let i = 0; i < data.length; i += 1) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

/** An opaque RGB PNG from BGRA pixels. */
export function encodePng(pixels: Buffer, width: number, height: number): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width; x += 1) {
      const from = (y * width + x) * 4;
      const to = row + 1 + x * 3;
      raw[to] = pixels[from + 2]!; raw[to + 1] = pixels[from + 1]!; raw[to + 2] = pixels[from]!;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * The desktop requests answered in this process; the others (UI Automation, OCR, JPEG conversion) go to `helper`.
 * On any other system, or where koffi cannot load, every request goes to `helper` as before.
 */
export function createWindowsTransport(helper: HelperTransport, options: { platform?: NodeJS.Platform } = {}): HelperTransport {
  const windows = (options.platform ?? process.platform) === "win32";
  let selfElevated: boolean | undefined;

  const reachable = (api: Api, hwnd: number): void => {
    selfElevated ??= elevated(api, process.pid);
    if (selfElevated || hwnd === 0) return;
    if (elevated(api, processIdOf(api, hwnd))) fail("elevated_window", "That window runs as administrator, so Windows drops input from a normal process. Ask the person to use it themselves.");
  };
  const reachableAt = (api: Api, x: number, y: number): void => {
    let hwnd = Number(api.WindowFromPoint({ x, y }));
    if (hwnd !== 0) hwnd = Number(api.GetAncestor(hwnd, 2));
    reachable(api, hwnd);
  };
  const screenArea = (api: Api): CaptureArea => ({ x: Number(api.GetSystemMetrics(76)), y: Number(api.GetSystemMetrics(77)), width: Number(api.GetSystemMetrics(78)), height: Number(api.GetSystemMetrics(79)) });
  const key = (api: Api, vk: number, up: boolean): void => {
    let flags = up ? 0x0002 : 0;
    if ((vk >= 0x21 && vk <= 0x28) || vk === 0x2d || vk === 0x2e || vk === 0x5b) flags |= 0x0001;
    api.keybd_event(vk, Number(api.MapVirtualKeyW(vk, 0)) & 0xff, flags, 0);
  };
  const mouseFlags = (button: string): [number, number] => (button === "right" ? [0x0008, 0x0010] : button === "middle" ? [0x0020, 0x0040] : [0x0002, 0x0004]);

  async function withClipboard<T>(api: Api, run: () => T): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (api.OpenClipboard(0) === true) {
        try { return run(); } finally { api.CloseClipboard(); }
      }
      await sleep(60);
    }
    return fail("clipboard_busy", "Another program is holding the clipboard.");
  }

  async function screenshot(api: Api, p: Params): Promise<Record<string, unknown>> {
    const screen = screenArea(api);
    let area = screen;
    if (str(p, "hwnd", "") !== "") {
      const rect = frameRect(api, hwndParam(p));
      area = intersect(screen, { x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top });
    }
    const region = p.region as Params | undefined;
    if (region !== undefined && region !== null) area = intersect(area, { x: area.x + num(region, "x", 0), y: area.y + num(region, "y", 0), width: num(region, "width", area.width), height: num(region, "height", area.height) });
    if (area.width <= 0 || area.height <= 0) fail("empty_capture", "The area to capture is empty or off screen.");
    let scale = typeof p.scale === "number" ? p.scale : 1;
    if (!(scale > 0 && scale <= 1)) scale = 1;
    let pixels = captureBgra(api, area);
    let width = area.width;
    let height = area.height;
    if (scale < 1) {
      const w = Math.max(1, Math.round(width * scale));
      const h = Math.max(1, Math.round(height * scale));
      pixels = shrinkBgra(pixels, width, height, w, h);
      width = w; height = h;
    }
    let bytes = encodePng(pixels, width, height);
    if (str(p, "format", "png") === "jpeg") {
      // The JPEG encoder is Windows' own, in the helper; it only converts a saved picture.
      const dir = await mkdtemp(path.join(os.tmpdir(), "osseo-shot-"));
      try {
        const png = path.join(dir, "shot.png");
        const jpg = path.join(dir, "shot.jpg");
        await writeFile(png, bytes);
        await helper.request("image.jpeg", { input: png, output: jpg, maxWidth: width }, 30_000);
        bytes = await readFile(jpg);
      } finally { await rm(dir, { recursive: true, force: true }); }
    }
    return { data: bytes.toString("base64"), width, height, originX: area.x, originY: area.y, captureWidth: area.width, captureHeight: area.height };
  }

  async function answer(method: string, p: Params): Promise<unknown> {
    const api = load();
    switch (method) {
      case "ping":
        selfElevated ??= elevated(api, process.pid);
        return { protocol: 1, os: `Windows ${os.release()}`, elevated: selfElevated };
      case "windows.list": {
        const limit = num(p, "limit", 50);
        const found: number[] = [];
        api.EnumWindows((hwnd: number) => {
          if (api.IsWindowVisible(hwnd) === true && Number(api.GetWindowTextLengthW(hwnd)) > 0 && !cloaked(api, hwnd)) found.push(Number(hwnd));
          return true;
        }, 0);
        const windows = found.slice(0, limit).map((hwnd) => windowRecord(api, hwnd)).filter((item) => item !== null);
        return { windows, truncated: found.length > limit };
      }
      case "window.active":
        return windowRecord(api, Number(api.GetForegroundWindow()));
      case "window.focus": {
        const hwnd = hwndParam(p);
        if (api.IsWindow(hwnd) !== true) fail("window_gone", "That window no longer exists.");
        const previous = windowRecord(api, Number(api.GetForegroundWindow()));
        if (api.IsIconic(hwnd) === true) api.ShowWindow(hwnd, 9);
        const foregroundThread = Number(api.GetWindowThreadProcessId(api.GetForegroundWindow(), [0]));
        const thisThread = Number(api.GetCurrentThreadId());
        const attached = foregroundThread !== 0 && foregroundThread !== thisThread && api.AttachThreadInput(thisThread, foregroundThread, true) === true;
        api.SetForegroundWindow(hwnd);
        if (attached) api.AttachThreadInput(thisThread, foregroundThread, false);
        await sleep(80);
        if (Number(api.GetForegroundWindow()) !== hwnd) {
          // Windows lets a program take the foreground only right after it sent input. A lone Alt tap counts and does
          // nothing else on its own; then try once more.
          key(api, 0x12, false);
          key(api, 0x12, true);
          api.SetForegroundWindow(hwnd);
          await sleep(80);
        }
        return { focused: Number(api.GetForegroundWindow()) === hwnd, previous, window: windowRecord(api, hwnd) };
      }
      case "screenshot":
        return await screenshot(api, p);
      case "screen.geometry":
        return screenArea(api);
      case "input.move": {
        const x = num(p, "x", 0); const y = num(p, "y", 0);
        reachableAt(api, x, y);
        api.SetCursorPos(x, y);
        return { x, y };
      }
      case "input.click": {
        const x = num(p, "x", 0); const y = num(p, "y", 0);
        const count = Math.max(1, Math.min(3, num(p, "count", 1)));
        const [down, up] = mouseFlags(str(p, "button", "left"));
        reachableAt(api, x, y);
        api.SetCursorPos(x, y);
        await sleep(30);
        for (let i = 0; i < count; i += 1) {
          api.mouse_event(down, 0, 0, 0, 0);
          api.mouse_event(up, 0, 0, 0, 0);
          if (i + 1 < count) await sleep(60);
        }
        return { x, y };
      }
      case "input.scroll": {
        if (p.x !== undefined && p.y !== undefined) {
          const x = num(p, "x", 0); const y = num(p, "y", 0);
          reachableAt(api, x, y);
          api.SetCursorPos(x, y);
          await sleep(30);
        }
        const vertical = num(p, "vertical", 0);
        const horizontal = num(p, "horizontal", 0);
        if (vertical !== 0) api.mouse_event(0x0800, 0, 0, (vertical * 120) >>> 0, 0);
        if (horizontal !== 0) api.mouse_event(0x1000, 0, 0, (horizontal * 120) >>> 0, 0);
        return { vertical, horizontal };
      }
      case "input.drag": {
        const x1 = num(p, "x1", 0); const y1 = num(p, "y1", 0); const x2 = num(p, "x2", 0); const y2 = num(p, "y2", 0);
        const duration = Math.max(50, Math.min(10_000, num(p, "durationMs", 300)));
        reachableAt(api, x1, y1);
        api.SetCursorPos(x1, y1);
        await sleep(40);
        api.mouse_event(0x0002, 0, 0, 0, 0);
        const steps = Math.max(4, Math.floor(duration / 25));
        for (let i = 1; i <= steps; i += 1) {
          api.SetCursorPos(Math.trunc(x1 + ((x2 - x1) * i) / steps), Math.trunc(y1 + ((y2 - y1) * i) / steps));
          await sleep(Math.floor(duration / steps));
        }
        api.mouse_event(0x0004, 0, 0, 0, 0);
        return { x: x2, y: y2 };
      }
      case "input.keys": {
        const vks = Array.isArray(p.vks) ? p.vks.map((vk) => Number(vk)) : [];
        if (vks.length === 0 || vks.some((vk) => !Number.isInteger(vk) || vk < 1 || vk > 254)) fail("bad_keys", "No keys were given.");
        const repeat = Math.max(1, Math.min(50, num(p, "repeat", 1)));
        const delay = Math.max(0, Math.min(1000, num(p, "delayMs", 20)));
        reachable(api, Number(api.GetForegroundWindow()));
        for (let round = 0; round < repeat; round += 1) {
          for (const vk of vks) key(api, vk, false);
          for (let i = vks.length - 1; i >= 0; i -= 1) key(api, vks[i]!, true);
          if (round + 1 < repeat && delay > 0) await sleep(delay);
        }
        return { sent: repeat };
      }
      case "clipboard.get":
        return await withClipboard(api, () => {
          if (api.IsClipboardFormatAvailable(13) !== true) return { text: null };
          const memory = Number(api.GetClipboardData(13));
          if (memory === 0) return { text: null };
          const pointer = api.GlobalLock(memory);
          if (pointer === null) return { text: null };
          try { return { text: String(api.koffi.decode(pointer, "char16_t", -1)) }; } finally { api.GlobalUnlock(memory); }
        });
      case "clipboard.set": {
        const text = str(p, "text", "");
        return await withClipboard(api, () => {
          api.EmptyClipboard();
          if (text.length === 0) return { length: 0 };
          const bytes = Buffer.from(`${text}\0`, "utf16le");
          const memory = Number(api.GlobalAlloc(0x0002, bytes.length));
          if (memory === 0) fail("clipboard_failed", "Windows could not allocate the clipboard text.");
          const pointer = api.GlobalLock(memory);
          api.CopyToGlobal(pointer, bytes, bytes.length);
          api.GlobalUnlock(memory);
          // After SetClipboardData succeeds the clipboard owns the memory.
          if (Number(api.SetClipboardData(13, memory)) === 0) { api.GlobalFree(memory); fail("clipboard_failed", "Windows refused the clipboard text."); }
          return { length: text.length };
        });
      }
      case "idle": {
        const info = { cbSize: 8, dwTime: 0 };
        if (api.GetLastInputInfo(info) !== true) fail("idle_unavailable", "Windows did not report the last input time.");
        const tick = Number(BigInt(api.GetTickCount64() as bigint | number) & 0xffffffffn);
        return { idleMs: (tick - info.dwTime) >>> 0 };
      }
      case "pointer.state": {
        const point = { x: 0, y: 0 };
        if (api.GetCursorPos(point) !== true) fail("pointer_unavailable", "Windows did not report the pointer position.");
        return { x: point.x, y: point.y, down: (Number(api.GetAsyncKeyState(0x01)) & 0x8000) !== 0 };
      }
      default:
        return fail("unknown_method", `Unknown method ${method}`);
    }
  }

  return {
    async request<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
      if (!windows || !NATIVE_METHODS.has(method)) return await helper.request<T>(method, params, timeoutMs);
      try {
        load();
      } catch (error) {
        throw new HelperError("native_unavailable", `The Windows desktop library could not load: ${error instanceof Error ? error.message : String(error)}`);
      }
      return (await answer(method, params)) as T;
    },
    close(): void { helper.close(); }
  };
}
