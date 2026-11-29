import net from "node:net";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHostPipe, ensurePrivateDirectory, hostSocketAddress, removeHostPipeFiles } from "@osseo/core";

/*
 * Socket and pid files of the host. Both live in <agentHome>/run (mode 0700);
 * the socket and the pid file are mode 0600, and the socket is created under
 * a 0177 umask so there is no window where another user could connect.
 * On Windows the host listens on a named pipe instead, and every connection
 * must prove it knows the secret in that private folder (core/host-channel.ts).
 */

export class HostError extends Error {
  constructor(readonly code: string, message: string, readonly pid?: number) { super(message); }
}

export interface HostPaths { runDir: string; socket: string; pid: string }

export function hostPaths(agentHome: string): HostPaths {
  const runDir = path.join(agentHome, "run");
  return { runDir, socket: hostSocketAddress(agentHome), pid: path.join(runDir, "host.pid") };
}

export async function ensureRunDir(agentHome: string): Promise<HostPaths> {
  const paths = hostPaths(agentHome);
  await mkdir(paths.runDir, { recursive: true, mode: 0o700 });
  await chmod(paths.runDir, 0o700).catch(() => undefined);
  return paths;
}

export async function readHostPid(agentHome: string): Promise<number | undefined> {
  try {
    const pid = Number.parseInt((await readFile(hostPaths(agentHome).pid, "utf8")).trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch { return undefined; }
}

/** "live": something accepts connections; "absent": no file; "stale": a file with no listener behind it. */
export async function probeSocket(socketPath: string, timeoutMs = 1000): Promise<"live" | "stale" | "absent"> {
  return await new Promise((resolve) => {
    const client = net.connect(socketPath);
    const done = (state: "live" | "stale" | "absent"): void => { clearTimeout(timer); client.destroy(); resolve(state); };
    const timer = setTimeout(() => done("stale"), timeoutMs);
    client.once("connect", () => done("live"));
    client.once("error", (error: NodeJS.ErrnoException) => done(error.code === "ENOENT" ? "absent" : "stale"));
  });
}

export interface HostListener {
  server: net.Server;
  /** Set on Windows: the secret every connection must prove it knows. */
  token?: string;
}

/**
 * Starts listening. Refuses with osseo_host_running when a live host owns
 * the socket; removes a stale socket first.
 */
export async function listenOnHostSocket(agentHome: string, onConnection: (socket: net.Socket) => void): Promise<HostListener> {
  const paths = await ensureRunDir(agentHome);
  const state = await probeSocket(paths.socket);
  if (state === "live") {
    const pid = await readHostPid(agentHome);
    throw new HostError("osseo_host_running", `An Osseo host is already running${pid === undefined ? "" : ` (pid ${pid})`}.`, pid);
  }
  let address = paths.socket;
  let token: string | undefined;
  if (process.platform === "win32") {
    // The folder's access list is what keeps the secret to this account, so a failure here stops the host.
    const restricted = await ensurePrivateDirectory(agentHome);
    if (!restricted.ok) throw new HostError("osseo_home_not_private", "The Osseo folder could not be restricted to this account, so no shared host is started.");
    ({ address, token } = await createHostPipe(agentHome));
  } else if (state === "stale") {
    await rm(address, { force: true });
  }
  const server = net.createServer(onConnection);
  const previousUmask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(address, () => { server.off("error", reject); resolve(); });
    });
  } finally {
    process.umask(previousUmask);
  }
  if (token === undefined) await chmod(address, 0o600).catch(() => undefined);
  await writeFile(paths.pid, `${process.pid}\n`, { mode: 0o600 });
  await chmod(paths.pid, 0o600).catch(() => undefined);
  return { server, ...(token === undefined ? {} : { token }) };
}

export async function removeHostFiles(agentHome: string): Promise<void> {
  const paths = hostPaths(agentHome);
  const pid = await readHostPid(agentHome);
  if (process.platform === "win32") {
    // Another host may have recorded its own pipe since: only the owner of the pid file removes them.
    if (pid === undefined || pid === process.pid) await removeHostPipeFiles(agentHome);
  } else {
    await rm(paths.socket, { force: true }).catch(() => undefined);
  }
  if (pid === undefined || pid === process.pid) await rm(paths.pid, { force: true }).catch(() => undefined);
}
