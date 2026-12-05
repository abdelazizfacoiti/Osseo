import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";

/*
 * Captures of the screen must not pile up for ever. Only names Osseo itself makes are removed; a file the person or
 * the agent named is theirs and stays.
 */
const OSSEO_CAPTURE = /^(?:screen-ocr-.+\.png|screenshot-[A-Za-z0-9._-]+-(?:screen|window)\.(?:png|jpg)|(?:settled|settle|inline|marks-in|marks-out)-[A-Za-z0-9-]+\.(?:png|jpg))$/;

export async function pruneScreenshots(osseoDir: string, retentionDays: number, now: number = Date.now()): Promise<number> {
  if (retentionDays <= 0) return 0;
  const directory = path.join(osseoDir, "screenshots");
  const names = await readdir(directory).catch(() => [] as string[]);
  const oldest = now - retentionDays * 86_400_000;
  let removed = 0;
  for (const name of names) {
    if (!OSSEO_CAPTURE.test(name)) continue;
    const file = path.join(directory, name);
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.mtimeMs >= oldest) continue;
      await rm(file, { force: true });
      removed += 1;
    } catch { /* Gone already, or in use: the next start tries again. */ }
  }
  return removed;
}
