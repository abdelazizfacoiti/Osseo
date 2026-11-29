import { access, readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { constants } from "node:fs";
function splitPathEnv(env = process.env) {
    return (env.PATH ?? "").split(path.delimiter).filter((entry) => entry.length > 0);
}
function isExecutableModeError(error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EACCES";
}
export async function isExecutable(filePath) {
    try {
        await access(filePath, constants.X_OK);
        return true;
    }
    catch (error) {
        return isExecutableModeError(error) ? false : false;
    }
}
// PATH lookups happen on every desktop/input action. Cache them per PATH
// value: binaries do not move mid-session, and access() storms (one stat per
// PATH dir per lookup) were the dominant cost of each click/type/hotkey.
const commandPathCache = new Map();
export function clearCommandPathCache() {
    commandPathCache.clear();
}
/** The name as typed, then with each PATHEXT extension when it has none. */
export function windowsCommandNames(command, env) {
    if (path.extname(command) !== "")
        return [command];
    const pathext = (env?.PATHEXT ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map((item) => item.trim()).filter(Boolean);
    return [command, ...pathext.map((extension) => `${command}${extension.toLowerCase()}`)];
}
export async function findCommandPath(command, context = {}) {
    if (command.trim().length === 0) {
        return undefined;
    }
    if (command.includes("/")) {
        const resolved = path.resolve(command);
        return (await isExecutable(resolved)) ? resolved : undefined;
    }
    const pathEnv = context.env?.PATH ?? process.env.PATH ?? "";
    const cacheKey = `${command}\0${pathEnv}`;
    const cached = commandPathCache.get(cacheKey);
    if (cached !== undefined || commandPathCache.has(cacheKey)) {
        return cached;
    }
    for (const dir of splitPathEnv(context.env)) {
        // Windows finds programs by extension (PATHEXT): "node" is node.exe, or node.cmd for npm shims.
        const names = process.platform === "win32" ? windowsCommandNames(command, context.env) : [command];
        for (const name of names) {
            const candidate = path.join(dir, name);
            if (await isExecutable(candidate)) {
                commandPathCache.set(cacheKey, candidate);
                return candidate;
            }
        }
    }
    commandPathCache.set(cacheKey, undefined);
    return undefined;
}
export function desktopEntryDirs(context = {}) {
    const homeDir = context.homeDir ?? os.homedir();
    return [
        path.join(homeDir, ".local", "share", "applications"),
        "/usr/local/share/applications",
        "/usr/share/applications",
        "/var/lib/snapd/desktop/applications"
    ];
}
function parseDesktopEntry(raw, desktopEntryPath) {
    const values = new Map();
    let inDesktopEntry = false;
    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed === "[Desktop Entry]") {
            inDesktopEntry = true;
            continue;
        }
        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
            inDesktopEntry = false;
            continue;
        }
        if (!inDesktopEntry || trimmed.length === 0 || trimmed.startsWith("#")) {
            continue;
        }
        const equalsIndex = trimmed.indexOf("=");
        if (equalsIndex === -1) {
            continue;
        }
        values.set(trimmed.slice(0, equalsIndex), trimmed.slice(equalsIndex + 1));
    }
    if (values.get("Type") !== "Application") {
        return undefined;
    }
    const displayName = values.get("Name");
    if (displayName === undefined || displayName.length === 0) {
        return undefined;
    }
    const exec = values.get("Exec");
    const entry = {
        appId: path.basename(desktopEntryPath, ".desktop"),
        displayName,
        desktopEntryPath,
        noDisplay: values.get("NoDisplay")?.toLowerCase() === "true",
        hidden: values.get("Hidden")?.toLowerCase() === "true"
    };
    if (exec !== undefined) {
        entry.exec = exec;
        const command = parseDesktopExec(exec)[0];
        if (command !== undefined) {
            entry.command = command;
        }
    }
    return entry;
}
export function parseDesktopExec(exec) {
    const cleaned = exec.replace(/%[fFuUdDnNickvm]/g, "").trim();
    const args = [];
    let current = "";
    let quote;
    let escaping = false;
    for (const char of cleaned) {
        if (escaping) {
            current += char;
            escaping = false;
            continue;
        }
        if (char === "\\") {
            escaping = true;
            continue;
        }
        if (quote !== undefined) {
            if (char === quote) {
                quote = undefined;
            }
            else {
                current += char;
            }
            continue;
        }
        if (char === "'" || char === "\"") {
            quote = char;
            continue;
        }
        if (/\s/.test(char)) {
            if (current.length > 0) {
                args.push(current);
                current = "";
            }
            continue;
        }
        current += char;
    }
    if (current.length > 0) {
        args.push(current);
    }
    return args;
}
export async function listDesktopEntries(context = {}) {
    const entries = [];
    for (const dir of desktopEntryDirs(context)) {
        let names;
        try {
            names = await readdir(dir);
        }
        catch {
            continue;
        }
        for (const name of names) {
            if (!name.endsWith(".desktop")) {
                continue;
            }
            const desktopEntryPath = path.join(dir, name);
            try {
                const entry = parseDesktopEntry(await readFile(desktopEntryPath, "utf8"), desktopEntryPath);
                if (entry !== undefined && !entry.hidden) {
                    entries.push(entry);
                }
            }
            catch {
                continue;
            }
        }
    }
    return entries;
}
export async function checkLinuxDependency(input, context = {}) {
    const kind = input.kind ?? "any";
    const commandPath = kind === "desktop_app" ? undefined : await findCommandPath(input.name, context);
    if (commandPath !== undefined) {
        return {
            found: true,
            kind: "command",
            name: input.name,
            commandPath,
            reason: "Command found on PATH."
        };
    }
    if (kind !== "command") {
        const query = input.name.toLowerCase();
        const desktopEntry = (await listDesktopEntries(context)).find((entry) => entry.appId.toLowerCase() === query ||
            entry.displayName.toLowerCase() === query ||
            entry.displayName.toLowerCase().includes(query));
        if (desktopEntry !== undefined) {
            return {
                found: true,
                kind: "desktop_app",
                name: input.name,
                desktopEntryPath: desktopEntry.desktopEntryPath,
                displayName: desktopEntry.displayName,
                reason: "Desktop entry found."
            };
        }
    }
    return {
        found: false,
        kind,
        name: input.name,
        reason: "No matching command or desktop entry found."
    };
}
//# sourceMappingURL=dependencies.js.map