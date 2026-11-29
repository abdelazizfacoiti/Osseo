import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHostAuth, createHostPipe, hostSocketAddress, proveToHost, removeHostPipeFiles } from "../host-channel.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const done of cleanups.splice(0).reverse()) await done(); });

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "osseo-channel-"));
  await mkdir(path.join(dir, "run"), { recursive: true });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A server on a local socket or pipe that speaks the host's half with `token`, and records every line it gets. */
async function serve(token: string | undefined, seen: string[]): Promise<string> {
  const dir = await home();
  const address = process.platform === "win32" ? `\\\\.\\pipe\\osseo-test-${process.pid}-${Math.random().toString(16).slice(2)}` : path.join(dir, "s.sock");
  const server = net.createServer((socket) => {
    let auth = token === undefined ? undefined : createHostAuth(token);
    let buffer = "";
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        seen.push(line);
        if (auth === undefined) { socket.write('{"ok":true}\n'); continue; }
        const step = auth(line);
        if (step.state === "continue") socket.write(step.reply);
        else if (step.state === "accepted") auth = undefined;
        else socket.destroy();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(address, resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  return address;
}

async function connect(address: string): Promise<net.Socket> {
  const socket = net.connect(address);
  await new Promise<void>((resolve, reject) => { socket.once("connect", () => resolve()); socket.once("error", reject); });
  cleanups.push(() => { socket.destroy(); });
  return socket;
}

const TOKEN = "a".repeat(64);

describe("host pipe proof", () => {
  it("lets two ends that share the secret talk, without ever sending it", async () => {
    const seen: string[] = [];
    const socket = await connect(await serve(TOKEN, seen));
    expect(await proveToHost(socket, TOKEN)).toBe(true);
    const reply = new Promise<string>((resolve) => socket.once("data", (data) => resolve(data.toString())));
    socket.write('{"ping":true}\n');
    expect(await reply).toContain('"ok":true');
    expect(seen.join()).not.toContain(TOKEN);
  });

  it("sends no request to a program that does not know the secret", async () => {
    const seen: string[] = [];
    const socket = await connect(await serve("b".repeat(64), seen));
    expect(await proveToHost(socket, TOKEN)).toBe(false);
    // Only the opening nonce reached it: no proof, no request, no secret.
    expect(seen).toHaveLength(1);
    expect(Object.keys(JSON.parse(seen[0]!).auth)).toEqual(["nonce"]);
  });

  it("refuses a client without the secret, a replayed proof and a skipped step", () => {
    const first = createHostAuth(TOKEN);
    expect(first('{"auth":{"nonce":"' + "1".repeat(32) + '"}}').state).toBe("continue");
    expect(first('{"auth":{"proof":"' + "0".repeat(64) + '"}}').state).toBe("refused");
    expect(createHostAuth(TOKEN)('{"shutdown":true}').state).toBe("refused");
    expect(createHostAuth(TOKEN)("not json").state).toBe("refused");
  });

  it("uses a new pipe name and secret for every host start, and no known name without one", async () => {
    const dir = await home();
    const none = hostSocketAddress(dir, { platform: "win32" });
    const one = await createHostPipe(dir);
    expect(hostSocketAddress(dir, { platform: "win32" })).toBe(one.address);
    expect(one.address).toMatch(/osseo-[0-9a-f]{32}$/);
    const two = await createHostPipe(dir);
    expect(two.address).not.toBe(one.address);
    expect(two.token).not.toBe(one.token);
    expect((await readFile(path.join(dir, "run", "host.token"), "utf8")).trim()).toBe(two.token);
    await removeHostPipeFiles(dir);
    expect(hostSocketAddress(dir, { platform: "win32" })).toBe(none);
    expect(hostSocketAddress(dir, { platform: "linux" })).toBe(path.join(dir, "run", "host.sock"));
  });
});
