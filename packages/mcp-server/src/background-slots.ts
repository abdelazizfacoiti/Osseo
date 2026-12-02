import { mkdirSync, openSync, closeSync, readFileSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { pidAlive } from "./host/start-lock.js";

/**
 * Background browser profiles are kept in a few stable slots (`background-1`, `background-2`, ...) instead of one per
 * display number, so a site the person logged into once in the background stays logged in for the next session. A
 * session takes the lowest free slot; a slot is held by a lock file `run/background-slots/<n>.lock` with the owner's
 * pid and session id (one host process serves several sessions). A lock whose process is gone is free again.
 */
export const MAX_PROFILE_SLOTS = 8;

function slotDirectory(osseoDir: string): string {
  return path.join(osseoDir, "run", "background-slots");
}

function lockFile(osseoDir: string, slot: number): string {
  return path.join(slotDirectory(osseoDir), `${slot}.lock`);
}

function holder(file: string): { pid: number; session: string } | undefined {
  try {
    const [pid, session] = readFileSync(file, "utf8").trim().split(" ");
    const number = Number(pid);
    return Number.isInteger(number) && number > 0 ? { pid: number, session: session ?? "" } : undefined;
  } catch {
    return undefined;
  }
}

/** Takes the lowest free slot for this session (the same one again when it already holds it); undefined when all are taken. */
export function claimProfileSlot(osseoDir: string, sessionId: string, alive: (pid: number) => boolean = pidAlive): number | undefined {
  mkdirSync(slotDirectory(osseoDir), { recursive: true, mode: 0o700 });
  for (let slot = 1; slot <= MAX_PROFILE_SLOTS; slot += 1) {
    const file = lockFile(osseoDir, slot);
    const owner = holder(file);
    if (owner !== undefined && owner.pid === process.pid && owner.session === sessionId) return slot;
    if (owner !== undefined && alive(owner.pid)) continue;
    if (owner !== undefined) rmSync(file, { force: true });
    try {
      const fd = openSync(file, "wx", 0o600);
      try { writeSync(fd, `${process.pid} ${sessionId}\n`); } finally { closeSync(fd); }
      return slot;
    } catch {
      // Another session took it between the read and the create; try the next one.
    }
  }
  return undefined;
}

/** Gives the slot back, only if this session holds it. */
export function releaseProfileSlot(osseoDir: string, sessionId: string, slot: number): void {
  const file = lockFile(osseoDir, slot);
  const owner = holder(file);
  if (owner !== undefined && owner.pid === process.pid && owner.session === sessionId) rmSync(file, { force: true });
}

/** Releases every slot this session holds in this process (on close). */
export function releaseAllProfileSlots(osseoDir: string, sessionId: string): void {
  for (let slot = 1; slot <= MAX_PROFILE_SLOTS; slot += 1) releaseProfileSlot(osseoDir, sessionId, slot);
}
