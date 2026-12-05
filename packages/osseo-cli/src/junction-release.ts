import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, symlink, unlink, rmdir } from "node:fs/promises";
import path from "node:path";
import type { InstallLayout } from "./install-layout.js";

/*
 * Switching the active release by replacing directory links (junctions on
 * Windows; `symlink(..., "junction")` is a plain symlink on other systems, which
 * is how the tests run). Nothing is renamed or deleted inside a release that is
 * in use: only the two links change. The switch is two steps (remove the old
 * link, create the new one), so it is not atomic; a failure puts the old link
 * back.
 */

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

async function exists(target: string): Promise<boolean> {
  return await lstat(target).then(() => true, () => false);
}

async function isLink(target: string): Promise<boolean> {
  return await lstat(target).then((stat) => stat.isSymbolicLink(), () => false);
}

/** The version recorded in `<dir>/version.json`, or undefined. */
export async function releaseVersion(directory: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await readFile(path.join(directory, "version.json"), "utf8")) as { version?: unknown };
    return typeof manifest.version === "string" && VERSION.test(manifest.version) ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

/** Removes a link without touching what it points to. */
async function removeLink(target: string): Promise<void> {
  if (!(await isLink(target))) return;
  try {
    await unlink(target);
  } catch {
    await rmdir(target);
  }
}

async function moveDirectory(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await cp(from, to, { recursive: true, force: true });
    await rm(from, { recursive: true, force: true });
  }
}

async function makeLink(target: string, link: string): Promise<void> {
  await symlink(target, link, "junction");
}

export interface ActivateResult {
  version: string;
  previousVersion?: string;
}

/** The release folder a link points to, or undefined when it is not a link or its target is gone. */
async function linkTarget(link: string): Promise<string | undefined> {
  return await isLink(link) ? await realpath(link).catch(() => undefined) : undefined;
}

/**
 * releases/<version>, or releases/<version>.2, .3 ... A new build may carry the same version number as one that is
 * installed: the folder a link points to is in use and is never removed or written over.
 */
async function releaseFolder(layout: InstallLayout, version: string, inUse: ReadonlySet<string>): Promise<string> {
  for (let attempt = 1; attempt <= 100; attempt += 1) {
    const candidate = path.join(layout.releases, attempt === 1 ? version : `${version}.${attempt}`);
    if (!(await exists(candidate))) return candidate;
    if (inUse.has(await realpath(candidate))) continue;
    try {
      await rm(candidate, { recursive: true, force: true });
      return candidate;
    } catch { /* Held open by a running process: take the next name. */ }
  }
  throw new Error("release_replace_failed");
}

/** Moves `staged` into releases, makes `current` a link to it and `current.previous` a link to the old release. */
export async function activateJunctionRelease(layout: InstallLayout, staged: string, version: string): Promise<ActivateResult> {
  if (!VERSION.test(version)) throw new Error("release_version_invalid");
  await mkdir(layout.releases, { recursive: true });
  const currentWasLink = await isLink(layout.current);
  const oldDirectory = await linkTarget(layout.current);
  const olderDirectory = await linkTarget(layout.previous);
  const inUse = new Set([oldDirectory, olderDirectory].filter((value): value is string => value !== undefined));
  const destination = await releaseFolder(layout, version, inUse);
  await moveDirectory(staged, destination);

  const keepOld = oldDirectory !== undefined && await releaseVersion(oldDirectory) !== undefined;
  if (currentWasLink) {
    if (keepOld) {
      await removeLink(layout.previous);
      await rm(layout.previous, { recursive: true, force: true });
      await makeLink(oldDirectory, layout.previous);
    }
    await removeLink(layout.current);
  } else if (await exists(layout.current)) {
    // A plain folder from an older layout: keep it as the previous release.
    await removeLink(layout.previous);
    await rm(layout.previous, { recursive: true, force: true });
    await rename(layout.current, layout.previous);
  }
  try {
    await makeLink(destination, layout.current);
  } catch (error) {
    if (keepOld) await makeLink(oldDirectory, layout.current).catch(() => undefined);
    throw error;
  }

  // Drop releases that are neither current nor previous. A folder that is in use stays; that is not an error.
  const keep = new Set([await linkTarget(layout.current), await linkTarget(layout.previous)]);
  for (const name of await readdir(layout.releases).catch(() => [] as string[])) {
    const folder = path.join(layout.releases, name);
    if (!keep.has(await realpath(folder).catch(() => folder))) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
  const previousVersion = await releaseVersion(layout.previous);
  return { version, ...(previousVersion === undefined ? {} : { previousVersion }) };
}

/** Swaps `current` and `current.previous`. */
export async function rollbackJunctionRelease(layout: InstallLayout): Promise<{ version: string; previousVersion?: string }> {
  const previousVersion = await releaseVersion(layout.previous);
  if (previousVersion === undefined) throw new Error("previous_release_missing");
  const currentVersion = await releaseVersion(layout.current);
  const previousDirectory = await linkTarget(layout.previous);
  if (previousDirectory === undefined) throw new Error("previous_release_missing");
  const currentDirectory = await linkTarget(layout.current);
  await removeLink(layout.current);
  await makeLink(previousDirectory, layout.current);
  await removeLink(layout.previous);
  if (currentDirectory !== undefined) await makeLink(currentDirectory, layout.previous);
  return { version: previousVersion, ...(currentVersion === undefined ? {} : { previousVersion: currentVersion }) };
}
