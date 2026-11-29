import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deploy, deployDrift, purge, type DeployOptions } from '../electron/core/deployer';
import { readGameLogs, logFindings, parseFabricLog } from '../electron/core/gamelog';
import { gameDef } from '../electron/core/games';
import { Store } from '../electron/core/store';
import { Service } from '../electron/core/service';
import { snapshotDiff } from '../shared/snapshot';
import type { Snapshot } from '../shared/types';
import { installed, profile, ver } from './fixtures';

const folders: { dir: string; parent: string }[] = [];
async function temporary(parent = os.tmpdir()) {
  const dir = await fs.mkdtemp(path.join(parent, 'lattice-regression-'));
  folders.push({ parent, dir });
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const { dir, parent } of folders.splice(0)) {
    if (path.dirname(path.resolve(dir)) !== path.resolve(parent) || !path.basename(dir).startsWith('lattice-regression-')) throw new Error('Unexpected test directory');
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function deployment(gameParent?: string) {
  const root = await temporary(gameParent);
  const data = await temporary();
  const stagedPath = path.join(data, 'stage');
  await fs.mkdir(stagedPath);
  await fs.writeFile(path.join(stagedPath, 'Original.dat'), 'modded');
  const mod = installed(ver('local', '1.0'), { stagedPath });
  const opts: DeployOptions = { root, order: [mod.key], mods: { [mod.key]: mod }, method: 'copy',
    backupDir: path.join(data, 'backup'), manifestPath: path.join(data, 'manifest.json') };
  const target = path.join(root, 'Original.dat');
  await fs.writeFile(target, 'original');
  return { opts, target, backup: path.join(opts.backupDir, 'Original.dat') };
}

describe('restoring original game files', () => {
  it.each(['purge', 'disable'])('restores an original across volumes on %s', async (action) => {
    const { opts, target, backup } = await deployment(process.env.LATTICE_TEST_GAME_VOLUME);
    if (process.env.LATTICE_TEST_GAME_VOLUME) {
      expect((await fs.stat(opts.root)).dev).not.toBe((await fs.stat(path.dirname(opts.backupDir))).dev);
    } else {
      // Exercise the same EXDEV branch on single-volume CI workers.
      const rename = fs.rename.bind(fs);
      vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if ((from === target && to === backup) || (from === backup && to === target)) throw Object.assign(new Error('Cross-device move'), { code: 'EXDEV' });
        return rename(from, to);
      });
    }
    expect((await deploy(opts)).failed).toEqual([]);
    expect(await fs.readFile(target, 'utf8')).toBe('modded');
    const result = action === 'purge' ? await purge(opts.manifestPath, opts.root, opts.backupDir) : await deploy({ ...opts, order: [] });
    expect(result.failed).toEqual([]);
    expect(await fs.readFile(target, 'utf8')).toBe('original');
    await expect(fs.stat(backup)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the original and retries an interrupted restore on a later deploy', async () => {
    const { opts, target, backup } = await deployment();
    await deploy(opts);
    const rename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (from === backup && to === target) throw Object.assign(new Error('Busy'), { code: 'EBUSY' });
      return rename(from, to);
    });
    const off = { ...opts, order: [] };
    expect((await purge(opts.manifestPath, opts.root, opts.backupDir)).failed).toContainEqual({ rel: 'Original.dat', error: 'EBUSY' });
    expect(JSON.parse(await fs.readFile(opts.manifestPath, 'utf8')).backups).toContain('Original.dat');
    expect(await fs.readFile(backup, 'utf8')).toBe('original');
    spy.mockRestore();
    expect((await deploy(off)).failed).toEqual([]);
    expect(await fs.readFile(target, 'utf8')).toBe('original');
  });

  it('detects a same-size edit and a missing manifest without overwriting the original backup', async () => {
    const { opts, target, backup } = await deployment();
    await deploy(opts);
    expect((await deployDrift(opts)).modified).toEqual([]);
    await fs.writeFile(target, 'edited');
    expect((await deployDrift(opts)).modified).toEqual(['Original.dat']);
    await fs.unlink(opts.manifestPath);
    await fs.unlink(target);
    expect((await deployDrift(opts)).missing).toEqual(['Original.dat']);
    expect((await deploy(opts)).failed).toEqual([]);
    expect(await fs.readFile(backup, 'utf8')).toBe('original');
    expect((await purge(opts.manifestPath, opts.root, opts.backupDir)).failed).toEqual([]);
    expect(await fs.readFile(target, 'utf8')).toBe('original');
  });

  it('preserves both originals if ownership was lost and another game file is present', async () => {
    const { opts, target, backup } = await deployment();
    await deploy(opts);
    await fs.unlink(opts.manifestPath);
    await fs.writeFile(target, 'edited game');
    expect((await deploy(opts)).failed).toContainEqual({ rel: 'Original.dat', error: 'BACKUP_REMAINS' });
    expect(await fs.readFile(target, 'utf8')).toBe('edited game');
    expect(await fs.readFile(backup, 'utf8')).toBe('original');
    expect((await purge(opts.manifestPath, opts.root, opts.backupDir)).failed).toHaveLength(1);
  });

  it('serializes deployment and cleanup for the same game', async () => {
    const { opts, target } = await deployment();
    const [first, second] = await Promise.all([deploy(opts), purge(opts.manifestPath, opts.root, opts.backupDir)]);
    expect(first.failed).toEqual([]);
    expect(second.failed).toEqual([]);
    expect(await fs.readFile(target, 'utf8')).toBe('original');
  });
});

describe('saving state after an I/O error', () => {
  it('reports a failed background save and writes the latest state on retry', async () => {
    const root = await temporary();
    const parent = path.join(root, 'blocked');
    await fs.writeFile(parent, 'occupied');
    const onError = vi.fn();
    const stateFile = path.join(parent, 'state.json');
    const store = new Store(stateFile, root, onError);
    store.save();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    await fs.unlink(parent);
    store.state.settings.theme = 'light';
    const first = store.flush();
    store.state.settings.maxParallelDownloads = 3;
    await Promise.all([first, store.flush()]);
    expect(JSON.parse(await fs.readFile(stateFile, 'utf8')).settings).toMatchObject({ theme: 'light', maxParallelDownloads: 3 });
  });

  it('loads the backup if the primary state file vanished', async () => {
    const root = await temporary();
    const file = path.join(root, 'state.json');
    await fs.writeFile(file + '.bak', JSON.stringify({ settings: { theme: 'light' } }));
    const state = new Store(file, root);
    expect(state.recovered).toBe(true);
    expect(state.state.settings.theme).toBe('light');
    await state.flush();
    expect(JSON.parse(await fs.readFile(file, 'utf8')).settings.theme).toBe('light');
  });

  it('migrates source tokens in the main state and backup and keeps them masked in public state', async () => {
    const root = await temporary();
    const file = path.join(root, 'state.json');
    const legacy = { githubToken: 'example-git', modrinthToken: 'example-mod', curseforgeKey: 'example-cf' };
    await fs.writeFile(file, JSON.stringify({ settings: legacy }));
    const protect = { encrypt: (s: string) => Buffer.from(s).toString('base64'), decrypt: (s: string) => Buffer.from(s, 'base64').toString() };
    const svc = new Service(file, root, protect);
    await svc.store.flush();
    for (const saved of [file, file + '.bak']) {
      const doc = await fs.readFile(saved, 'utf8');
      for (const [key, value] of Object.entries(legacy)) {
        expect(doc).not.toContain(value);
        expect(protect.decrypt(JSON.parse(doc).sourceKeys[key])).toBe(value);
      }
    }
    const next = new Service(file, root, protect);
    expect(next.state()).not.toHaveProperty('sourceKeys');
    expect(next.state().settings).toMatchObject({ githubToken: '••••', modrinthToken: '••••', curseforgeKey: '••••' });
    next.updateSettings({ githubToken: '••••', curseforgeKey: undefined, modrinthToken: 'replacement' });
    await next.store.flush();
    const keys = JSON.parse(await fs.readFile(file, 'utf8')).sourceKeys;
    expect(protect.decrypt(keys.githubToken)).toBe(legacy.githubToken);
    expect(protect.decrypt(keys.modrinthToken)).toBe('replacement');
    expect(keys.curseforgeKey).toBeUndefined();
  });
});

describe('evidence for the last Minecraft session', () => {
  it('retains positive observations and does not accuse absent mods in a truncated Fabric list', () => {
    const facts = parseFabricLog('Fabric Loader\nLoading 3 mods:\n\t- first 1.0\n\t   \\-- nested 1.0')!;
    expect(facts).toMatchObject({ loaded: ['first'], bundled: ['nested'], complete: false });
    expect(logFindings([{ facts, file: 'latest.log', mtime: 100 }], [{ key: 'second', title: 'Second', names: [{ loader: 'Fabric', id: 'second' }] }], 0).issues).toEqual([]);
  });

  it('keeps yesterday’s Forge failure out of current Fabric, vanilla and Forge sessions', async () => {
    const root = await temporary();
    const logs = path.join(root, 'logs');
    await fs.mkdir(logs);
    const forge = '[28Nov2026 12:01:01.120] [main/INFO] ModLauncher running: args\nMissing or unsupported mandatory dependencies';
    await fs.writeFile(path.join(logs, 'debug.log'), forge);
    const latest = path.join(logs, 'latest.log');
    const def = gameDef('minecraft')!;
    await fs.writeFile(latest, 'Fabric Loader\nLoading 1 mod:\n\t- fabricloader 1.0');
    expect((await readGameLogs(def, root))[0].facts).toMatchObject({ loader: 'Fabric', failed: [] });
    expect((await readGameLogs(def, root))[0].facts.fatal).toBeUndefined();
    await fs.writeFile(latest, 'Vanilla Minecraft');
    expect(await readGameLogs(def, root)).toEqual([]);
    await fs.writeFile(latest, '[29Nov2026 12:01:01.120] [main/INFO] ModLauncher running: args');
    expect((await readGameLogs(def, root))[0].facts.fatal).toBeUndefined();
    await fs.writeFile(latest, forge.split('\n')[0] + '\n');
    expect((await readGameLogs(def, root))[0].facts.fatal).toBeTruthy();
  });
});

it('finds snapshot changes in rules, collection membership and installer choices at the same mod version', () => {
  const mod = installed(ver('example', '1.0'));
  const p = profile([mod]);
  const s: Snapshot = { id: 's', profileId: p.id, label: 'snapshot', createdAt: p.createdAt, mods: structuredClone(p.mods), rules: [], collections: [] };
  expect(snapshotDiff(s, p)).toMatchObject({ changed: [], rules: false, collections: false });
  p.rules = [{ subject: mod.key, other: 'other', kind: 'before' }];
  p.collections.push('c');
  expect(snapshotDiff(s, p)).toMatchObject({ changed: [], rules: true, collections: true });
  mod.choices = { visual: { texture: ['green'] } };
  expect(snapshotDiff(s, p).changed).toEqual([mod.key]);
  mod.choices = undefined;
  mod.layout = { roots: ['high'] };
  expect(snapshotDiff(s, p).changed).toEqual([mod.key]);
});

it.each(['file', 'directory'])('relocates a missing hashed local %s between two libraries', async (kind) => {
  const home = await temporary();
  const a = new Service(path.join(home, 'A.json'), path.join(home, 'A'));
  const b = new Service(path.join(home, 'B.json'), path.join(home, 'B'));
  const first = path.join(home, 'game-a'), second = path.join(home, 'game-b');
  await fs.mkdir(first);
  await fs.mkdir(second);
  const ga = await a.addGame('cyberpunk2077', first);
  const gb = await b.addGame('cyberpunk2077', second);
  const source = path.join(home, kind === 'file' ? 'Fixture.archive' : 'Fixture');
  const rel = path.join('archive', 'pc', 'mod', 'Fixture.archive');
  if (kind === 'directory') await fs.mkdir(path.dirname(path.join(source, rel)), { recursive: true });
  await fs.writeFile(kind === 'file' ? source : path.join(source, rel), 'data');
  await a.applyPlan((await a.importLocal(ga.activeProfileId, [source])).id);
  const exported = path.join(home, 'pack.lattice.json');
  await a.exportProfile(ga.activeProfileId, exported);
  const c = await b.importCollectionFile(exported);
  const moved = path.join(home, 'other-' + path.basename(source));
  await fs.rename(source, moved);
  const plan = await b.planCollection(gb.activeProfileId, c.id);
  const issue = plan.issues.find((i) => i.code === 'local-input')!;
  expect(plan.ok).toBe(false);
  expect(issue.localInput?.kind).toBe(kind);
  await expect(b.applyPlan(plan.id, true)).rejects.toThrow();
  await fs.writeFile(kind === 'file' ? moved : path.join(moved, rel), 'xxxx');
  await expect(b.locateCollectionInput(plan.id, issue.id, moved)).rejects.toThrow();
  await fs.writeFile(kind === 'file' ? moved : path.join(moved, rel), 'data');
  const repaired = await b.locateCollectionInput(plan.id, issue.id, moved);
  expect(repaired.ok).toBe(true);
  expect((await b.applyPlan(repaired.id)).applied).toBe(1);
  expect(await fs.readFile(path.join(second, rel), 'utf8')).toBe('data');
  await Promise.all([a.store.flush(), b.store.flush()]);
});
