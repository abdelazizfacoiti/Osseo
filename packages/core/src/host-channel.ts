import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

/*
 * How sessions reach the per-user Osseo host.
 *
 * Linux and macOS: a socket file, <home>/run/host.sock, that only the owner can open.
 *
 * Windows: a named pipe. Pipe names are visible to every user of the machine and a pipe carries no file
 * permissions of ours, so the file system protects nothing here. The host therefore makes a new random pipe name
 * and a new secret each time it starts, both kept in the private Osseo folder, and the two ends prove to each
 * other that they know the secret before anything else is sent. The secret itself never crosses the pipe, so a
 * program that creates a pipe with an old name learns nothing and receives no request.
 */

const NO_PIPE = "\\\\.\\pipe\\osseo-no-host";

export interface HostChannelOptions {
  /** Test seam: defaults to this machine. */
  platform?: NodeJS.Platform;
}

const isWindows = (options: HostChannelOptions): boolean => (options.platform ?? process.platform) === "win32";
const pipeFile = (agentHome: string): string => path.join(agentHome, "run", "host.pipe");
const tokenFile = (agentHome: string): string => path.join(agentHome, "run", "host.token");

/** What net.connect and net.listen take. On Windows a name that no host uses when none has been recorded. */
export function hostSocketAddress(agentHome: string, options: HostChannelOptions = {}): string {
  if (!isWindows(options)) return path.join(agentHome, "run", "host.sock");
  try {
    const name = readFileSync(pipeFile(agentHome), "utf8").trim();
    return /^\\\\\.\\pipe\\osseo-[0-9a-f]{32}$/.test(name) ? name : NO_PIPE;
  } catch {
    return NO_PIPE;
  }
}

/** Windows host start: records a fresh pipe name and secret. The run folder must already be private. */
export async function createHostPipe(agentHome: string): Promise<{ address: string; token: string }> {
  const address = `\\\\.\\pipe\\osseo-${randomBytes(16).toString("hex")}`;
  const token = randomBytes(32).toString("hex");
  await writeFile(tokenFile(agentHome), `${token}\n`, { mode: 0o600 });
  await writeFile(pipeFile(agentHome), `${address}\n`, { mode: 0o600 });
  return { address, token };
}

export async function removeHostPipeFiles(agentHome: string): Promise<void> {
  await rm(pipeFile(agentHome), { force: true }).catch(() => undefined);
  await rm(tokenFile(agentHome), { force: true }).catch(() => undefined);
}

function proof(token: string, side: "host" | "client", clientNonce: string, hostNonce: string): string {
  return createHmac("sha256", token).update(`${side}|${clientNonce}|${hostNonce}`).digest("hex");
}

function same(a: string, b: unknown): boolean {
  if (typeof b !== "string") return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

const NONCE = /^[0-9a-f]{32}$/;

/**
 * The client's half on an open connection: resolves true once the host has proved it knows the secret and ours has
 * been sent. Nothing else is written before that.
 */
export async function proveToHost(socket: net.Socket, token: string, timeoutMs = 3_000): Promise<boolean> {
  const nonce = randomBytes(16).toString("hex");
  return await new Promise<boolean>((resolve) => {
    let buffer = "";
    const finish = (ok: boolean): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", onClose);
      resolve(ok);
    };
    const onClose = (): void => finish(false);
    const onData = (chunk: Buffer | string): void => {
      buffer += chunk.toString();
      if (buffer.length > 1_024) { finish(false); return; }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        const reply = JSON.parse(buffer.slice(0, newline)) as { auth?: { nonce?: unknown; proof?: unknown } };
        const hostNonce = reply.auth?.nonce;
        if (typeof hostNonce !== "string" || !NONCE.test(hostNonce) || !same(proof(token, "host", nonce, hostNonce), reply.auth?.proof)) { finish(false); return; }
        socket.write(`${JSON.stringify({ auth: { proof: proof(token, "client", nonce, hostNonce) } })}\n`);
        finish(true);
      } catch {
        finish(false);
      }
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.on("data", onData);
    socket.once("close", onClose);
    socket.write(`${JSON.stringify({ auth: { nonce } })}\n`);
  });
}

export type HostAuthStep = { state: "continue"; reply: string } | { state: "accepted" } | { state: "refused" };

/** The host's half for one connection: feed it each line until it says accepted or refused. */
export function createHostAuth(token: string): (line: string) => HostAuthStep {
  let nonces: { client: string; host: string } | undefined;
  return (line) => {
    try {
      const message = JSON.parse(line) as { auth?: { nonce?: unknown; proof?: unknown } };
      if (nonces === undefined) {
        const client = message.auth?.nonce;
        if (typeof client !== "string" || !NONCE.test(client)) return { state: "refused" };
        nonces = { client, host: randomBytes(16).toString("hex") };
        return { state: "continue", reply: `${JSON.stringify({ auth: { nonce: nonces.host, proof: proof(token, "host", client, nonces.host) } })}\n` };
      }
      return same(proof(token, "client", nonces.client, nonces.host), message.auth?.proof) ? { state: "accepted" } : { state: "refused" };
    } catch {
      return { state: "refused" };
    }
  };
}

/**
 * Connects to the host and, on Windows, completes the proof. Rejects with ENOENT or ECONNREFUSED as net does when
 * nothing listens, and with code OSSEO_HOST_AUTH when something answers that cannot prove it is our host.
 */
export async function connectToHost(agentHome: string, options: HostChannelOptions = {}): Promise<net.Socket> {
  const socket = net.connect(hostSocketAddress(agentHome, options));
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.once("connect", () => { socket.off("error", reject); resolve(); });
  });
  if (!isWindows(options)) return socket;
  socket.on("error", () => undefined);
  const token = await readFile(tokenFile(agentHome), "utf8").then((text) => text.trim(), () => "");
  if (token.length === 64 && await proveToHost(socket, token)) return socket;
  socket.destroy();
  throw Object.assign(new Error("The program on the Osseo host pipe did not prove it is this account's Osseo host."), { code: "OSSEO_HOST_AUTH" });
}
