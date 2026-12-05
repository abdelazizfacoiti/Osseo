import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneScreenshots } from "../screenshot-retention.js";

const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true }))); });

async function homeWith(names: string[], ageDays: number): Promise<string> {
  const home = await mkdtemp(path.join(os.tmpdir(), "osseo-retention-"));
  homes.push(home);
  await mkdir(path.join(home, "screenshots"));
  const then = new Date(Date.now() - ageDays * 86_400_000);
  for (const name of names) {
    await writeFile(path.join(home, "screenshots", name), "x");
    await utimes(path.join(home, "screenshots", name), then, then);
  }
  return home;
}

const OURS = ["screen-ocr-h_1-abc.png", "screen-ocr-session_a-b.png", "screenshot-h_00939a315468-window.png", "screenshot-session_1-screen.jpg", "settled-ab12.png", "inline-ab12.jpg", "marks-out-ab-12.jpg"];
const THEIRS = ["invoice.png", "whatsapp-1.png", "screenshot-of-the-bug.png", "test.png"];

describe("screenshot retention", () => {
  it("removes old captures Osseo named, and never a file someone named", async () => {
    const home = await homeWith([...OURS, ...THEIRS], 30);
    expect(await pruneScreenshots(home, 7)).toBe(OURS.length);
    expect((await readdir(path.join(home, "screenshots"))).sort()).toEqual([...THEIRS].sort());
  });

  it("keeps recent captures, and everything when retention is 0", async () => {
    const recent = await homeWith(OURS, 1);
    expect(await pruneScreenshots(recent, 7)).toBe(0);
    const old = await homeWith(OURS, 400);
    expect(await pruneScreenshots(old, 0)).toBe(0);
  });
});
