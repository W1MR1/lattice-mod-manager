// Deployment: links staged files into the game folder in load order (later
// mods win). A manifest records every file we own; game files we overwrite are
// backed up and restored on purge, so the game folder can always be returned
// to its original state.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { hashFile } from './downloader';
import type { DeployResult, InstalledMod } from '../../shared/types';
import type { FileOverlap } from './compat';
import { walk } from './installer';
import { GAME_ROOT } from './layout';

interface Owned {
  rel: string;
  owner: string;
  staged: string;
  method: 'hardlink' | 'copy';
}

interface Manifest {
  root: string;
  /** the game folder, for files that go beside the deploy root (staged under GAME_ROOT) */
  gameRoot?: string;
  files: Record<string, Owned>;
  backups: string[];
  createdDirs: string[];
  deployedAt: string;
}

const norm = (rel: string) => (process.platform === 'win32' ? rel.toLowerCase() : rel);

/**
 * Where a staged file lives in the game: under the deploy root, or — for files
 * staged under GAME_ROOT (a script extender, an ENB) — in the game folder itself.
 */
export function targetOf(root: string, gameRoot: string | undefined, rel: string): string {
  if (gameRoot && rel.startsWith(`${GAME_ROOT}/`)) return path.join(gameRoot, rel.slice(GAME_ROOT.length + 1));
  return path.join(root, rel);
}

/** The folder a target is counted from when Lattice notes which folders it created. */
const baseOf = (root: string, gameRoot: string | undefined, rel: string) => (gameRoot && rel.startsWith(`${GAME_ROOT}/`) ? gameRoot : root);
const fileCache = new Map<string, string[]>();

export async function stagedFiles(dir: string): Promise<string[]> {
  let list = fileCache.get(dir);
  if (!list) {
    list = await walk(dir);
    fileCache.set(dir, list);
  }
  return list;
}

export function forgetStaged(dir: string) {
  fileCache.delete(dir);
}

async function readManifest(file: string, root: string): Promise<Manifest> {
  try {
    const man = JSON.parse(await fs.readFile(file, 'utf8')) as Manifest;
    // Older manifests stored lower-case backup keys; retain the original spelling when available.
    man.backups = man.backups.map((rel) => man.files[norm(rel)]?.rel ?? rel);
    return man;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { root, files: {}, backups: [], createdDirs: [], deployedAt: '' };
  }
}

async function exists(p: string) {
  try {
    await fs.lstat(p);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

export async function computeOverlaps(order: string[], mods: Record<string, InstalledMod>): Promise<FileOverlap[]> {
  const owners = new Map<string, { path: string; keys: string[] }>();
  for (const key of order) {
    const m = mods[key];
    if (!m?.enabled || !m.stagedPath) continue;
    for (const rel of await stagedFiles(m.stagedPath)) {
      if (/^BepInEx\/config\//i.test(rel)) continue; // configs are expected to be shared
      const k = norm(rel);
      const o = owners.get(k);
      if (o) o.keys.push(key);
      else owners.set(k, { path: rel, keys: [key] });
    }
  }
  return [...owners.values()].filter((o) => o.keys.length > 1);
}

export interface DeployOptions {
  root: string;
  /** the game folder itself, when the deploy root is a folder inside it */
  gameRoot?: string;
  order: string[];
  mods: Record<string, InstalledMod>;
  manifestPath: string;
  backupDir: string;
  method: 'hardlink' | 'copy';
}

export interface DeployFailure {
  rel: string;
  error: string;
}

const failure = (rel: string, e: unknown): DeployFailure => ({ rel, error: (e as NodeJS.ErrnoException).code ?? (e as Error).message });

/** Files the profile wants in the game folder: later mods in the order win. */
async function wantedFiles(o: Pick<DeployOptions, 'order' | 'mods' | 'method'>) {
  const want = new Map<string, Owned>();
  const contenders = new Map<string, string[]>();
  for (const key of o.order) {
    const m = o.mods[key];
    if (!m?.enabled || !m.stagedPath) continue;
    for (const rel of await stagedFiles(m.stagedPath)) {
      const k = norm(rel);
      contenders.set(k, [...(contenders.get(k) ?? []), key]);
      want.set(k, { rel, owner: key, staged: path.join(m.stagedPath, rel), method: o.method });
    }
  }
  return { want, contenders };
}

/** The manifest for this folder; one written for another folder (the game moved) owns nothing here. */
async function manifestFor(file: string, root: string): Promise<Manifest> {
  const man = await readManifest(file, root);
  if (norm(path.resolve(man.root || root)) !== norm(path.resolve(root))) return { root, files: {}, backups: [], createdDirs: [], deployedAt: '' };
  return man;
}

const manifestWrites = new Map<string, Promise<unknown>>();

async function withManifest<T>(file: string, work: () => Promise<T>): Promise<T> {
  const key = norm(path.resolve(file));
  const previous = manifestWrites.get(key) ?? Promise.resolve();
  const task = previous.catch(() => undefined).then(work);
  manifestWrites.set(key, task);
  try {
    return await task;
  } finally {
    if (manifestWrites.get(key) === task) manifestWrites.delete(key);
  }
}

/**
 * Brings the game folder to the profile. A file that cannot be changed (the
 * game or launcher keeps it open) does not stop the rest: it is reported in
 * `failed` and stays in the manifest, so the next run tries again.
 */
export function deploy(o: DeployOptions): Promise<DeployResult> {
  return withManifest(o.manifestPath, () => deployFiles(o));
}

async function deployFiles(o: DeployOptions): Promise<DeployResult> {
  const man = await manifestFor(o.manifestPath, o.root);
  const { want, contenders } = await wantedFiles(o);
  const failed: DeployFailure[] = [];
  let removed = 0;
  let backedUp = 0;
  let deployed = 0;
  const methods = new Set<'hardlink' | 'copy'>();

  try {
    // 1. Remove files we own that are no longer wanted or changed owner.
    for (const [k, owned] of Object.entries(man.files)) {
      const w = want.get(k);
      if (w && w.staged === owned.staged) continue;
      try {
        await fs.rm(targetOf(o.root, o.gameRoot, owned.rel), { force: true });
      } catch (e) {
        failed.push(failure(owned.rel, e));
        continue;
      }
      delete man.files[k];
      removed++;
    }

    // A backup can outlive its placed file when restoration or installation was interrupted.
    for (const rel of [...man.backups]) {
      if (!want.has(norm(rel)) && !man.files[norm(rel)]) await restoreBackup(man, rel, o.backupDir, o.root, o.gameRoot, failed);
    }

    // 2. Place wanted files.
    for (const [k, w] of want) {
      const target = targetOf(o.root, o.gameRoot, w.rel);
      const cur = man.files[k];
      if (cur && cur.staged === w.staged && (await exists(target))) {
        methods.add(cur.method);
        continue;
      }
      if (cur && cur.staged !== w.staged) continue; // the old version could not be removed above
      try {
        const bak = path.join(o.backupDir, w.rel);
        if (!cur && await exists(bak)) {
          // With no owner recorded, a newly created game file may be a second original.
          if (await exists(target)) {
            failed.push({ rel: w.rel, error: 'BACKUP_REMAINS' });
            continue;
          }
          if (!man.backups.some((rel) => norm(rel) === k)) man.backups.push(w.rel);
        } else if (!cur && await exists(target)) {
          await fs.mkdir(path.dirname(bak), { recursive: true });
          await moveFile(target, bak);
          if (!man.backups.some((rel) => norm(rel) === k)) man.backups.push(w.rel);
          backedUp++;
        } else {
          await fs.rm(target, { force: true });
        }
        await mkdirTracked(path.dirname(target), baseOf(o.root, o.gameRoot, w.rel), man);
        let method: 'hardlink' | 'copy' = o.method;
        if (method === 'hardlink') {
          try {
            await fs.link(w.staged, target);
          } catch {
            method = 'copy'; // different volume or file system without hard links
          }
        }
        if (method === 'copy') await fs.copyFile(w.staged, target);
        methods.add(method);
        man.files[k] = { ...w, method };
        deployed++;
      } catch (e) {
        failed.push(failure(w.rel, e));
      }
    }

    await removeEmptyDirs(man);
  } finally {
    man.root = o.root;
    man.gameRoot = o.gameRoot;
    man.deployedAt = new Date().toISOString();
    await saveManifest(o.manifestPath, man);
  }

  const conflicts = [...contenders]
    .filter(([, keys]) => keys.length > 1)
    .map(([k, keys]) => ({ path: want.get(k)!.rel, winner: keys[keys.length - 1], losers: keys.slice(0, -1) }));
  return {
    deployed,
    removed,
    backedUp,
    method: methods.size > 1 ? 'mixed' : ([...methods][0] ?? o.method),
    conflicts,
    failed,
  };
}

// Reopening Home should not stream every unchanged copy in a large game again.
const digests = new Map<string, { signature: string; digest: string }>();

async function contentDigest(file: string, st: import('node:fs').Stats) {
  const signature = [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join('/');
  const hit = digests.get(file);
  if (hit?.signature === signature) return hit.digest;
  const digest = await hashFile(file, 'sha256');
  if (digests.size >= 16_384) digests.delete(digests.keys().next().value!);
  digests.set(file, { signature, digest });
  return digest;
}

/**
 * How the game folder differs from what the profile wants, without changing it:
 * `missing` — our files that are gone, `stale` — our files that should be gone.
 */
export async function deployDrift(o: DeployOptions) {
  const man = await manifestFor(o.manifestPath, o.root);
  const { want } = await wantedFiles(o);
  const missing: string[] = [];
  const stale: string[] = [];
  const modified: string[] = [];
  for (const [key, w] of want) {
    const target = targetOf(o.root, o.gameRoot, w.rel);
    const st = await fs.stat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!st) {
      missing.push(w.rel);
      continue;
    }
    const owned = man.files[key];
    if (owned?.staged !== w.staged || owned.method !== 'copy') continue;
    const source = await fs.stat(w.staged);
    if (!st.isFile() || st.size !== source.size || await contentDigest(target, st) !== await contentDigest(w.staged, source)) modified.push(w.rel);
  }
  for (const [key, owned] of Object.entries(man.files)) {
    if (want.get(key)?.staged !== owned.staged && await exists(targetOf(o.root, o.gameRoot, owned.rel))) stale.push(owned.rel);
  }
  return { missing, stale, modified };
}

/** Files Lattice placed into the game folder (relative paths), to tell them from foreign ones. */
export async function ownedFiles(manifestPath: string, root: string): Promise<Set<string>> {
  const man = await manifestFor(manifestPath, root);
  return new Set(Object.keys(man.files));
}

/** The same as absolute paths (lower case), wherever each file went. */
export async function ownedPaths(manifestPath: string, root: string, gameRoot?: string): Promise<Set<string>> {
  const man = await manifestFor(manifestPath, root);
  return new Set(Object.values(man.files).map((f) => path.resolve(targetOf(root, gameRoot ?? man.gameRoot, f.rel)).toLowerCase()));
}

/** Takes every file we placed out of the game folder and restores the game's own files. */
export function purge(manifestPath: string, root: string, backupDir: string) {
  return withManifest(manifestPath, () => purgeFiles(manifestPath, root, backupDir));
}

async function purgeFiles(manifestPath: string, root: string, backupDir: string): Promise<{ removed: number; failed: DeployFailure[] }> {
  const man = await readManifest(manifestPath, root);
  const base = man.root || root;
  const failed: DeployFailure[] = [];
  let removed = 0;
  for (const [k, owned] of Object.entries(man.files)) {
    try {
      await fs.rm(targetOf(base, man.gameRoot, owned.rel), { force: true });
    } catch (e) {
      failed.push(failure(owned.rel, e));
      continue;
    }
    delete man.files[k];
    removed++;
  }
  for (const rel of [...man.backups]) {
    if (man.files[norm(rel)]) continue; // our file is still there; restore once it is gone
    await restoreBackup(man, rel, backupDir, base, man.gameRoot, failed);
  }
  await removeEmptyDirs(man);
  if (!failed.length) {
    // Unindexed originals left by older installations require manual recovery.
    for (const rel of await remainingBackups(backupDir)) failed.push({ rel, error: 'BACKUP_REMAINS' });
  }
  if (failed.length) await saveManifest(manifestPath, man);
  else await fs.rm(manifestPath, { force: true });
  return { removed, failed };
}

export async function remainingBackups(dir: string): Promise<string[]> {
  if (!await exists(dir)) return [];
  const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => !entry.isDirectory()).map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)));
}

async function saveManifest(file: string, manifest: Manifest) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(manifest, null, 1));
  await fs.rename(tmp, file);
}

async function moveFile(source: string, target: string) {
  try {
    await fs.rename(source, target);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
  }
  // Commit only a verified complete copy on the destination volume.
  const tmp = target + '.' + randomUUID() + '.tmp';
  try {
    await fs.copyFile(source, tmp);
    const [original, copied] = await Promise.all([hashFile(source, 'sha256'), hashFile(tmp, 'sha256')]);
    if (original !== copied) throw new Error('EIO');
    await fs.rename(tmp, target);
    await fs.unlink(source);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function restoreBackup(man: Manifest, rel: string, backupDir: string, root: string, gameRoot: string | undefined, failed: DeployFailure[]) {
  const target = targetOf(root, gameRoot, rel);
  try {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await moveFile(path.join(backupDir, rel), target);
    man.backups = man.backups.filter((entry) => entry !== rel);
  } catch (error) {
    failed.push(failure(rel, error));
  }
}

async function mkdirTracked(dir: string, root: string, man: Manifest) {
  const missing: string[] = [];
  let d = dir;
  while (d.length > root.length && !(await exists(d))) {
    missing.push(d);
    d = path.dirname(d);
  }
  await fs.mkdir(dir, { recursive: true });
  for (const m of missing) if (!man.createdDirs.includes(m)) man.createdDirs.push(m);
}

async function removeEmptyDirs(man: Manifest) {
  const dirs = [...man.createdDirs].sort((a, b) => b.length - a.length);
  for (const d of dirs) {
    try {
      const entries = await fs.readdir(d);
      if (entries.length === 0) {
        await fs.rmdir(d);
        man.createdDirs = man.createdDirs.filter((x) => x !== d);
      }
    } catch {
      man.createdDirs = man.createdDirs.filter((x) => x !== d);
    }
  }
}
