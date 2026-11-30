import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import { remainingBackups } from './core/deployer';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { listArchive, listTree, sevenZip } from './core/archives';
import { isBepInExPack } from './core/games';
import type { LaunchTarget } from './core/launch';
import { systemEnv } from './core/detect';
import { Service } from './core/service';
import { LANGS, langFromLcid, langFromLocale, type Lang } from '../shared/i18n';
import { API_METHODS } from '../shared/api';
import { t } from '../shared/i18n';

const smoke = process.argv.includes('--smoke');
const flag = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
// --home keeps the throwaway profile between runs (screenshots in several languages without downloading twice)
if (smoke) app.setPath('userData', flag('home') ?? path.join(os.tmpdir(), `lattice-smoke-${Date.now()}`));
const trace = (msg: string) => {
  if (smoke) void fs.appendFile(path.join(process.cwd(), 'smoke-trace.txt'), `${new Date().toISOString()} ${msg}\n`);
};
trace(`start argv=${process.argv.join(' ')}`);

let win: BrowserWindow | null = null;
let service: Service;

// Only the methods of shared/api.ts are reachable from the renderer.
const ALLOWED = new Set<string>(API_METHODS);
// every name in that list must be a method of the service: checked when this file is compiled
const _methods: readonly (keyof Service)[] = API_METHODS;
void _methods;

const OVERLAY = {
  dark: { color: '#0e0f10', symbolColor: '#a9a6a0', height: 40 },
  light: { color: '#f4f2ee', symbolColor: '#5d5952', height: 40 },
};

function send(channel: string, payload: unknown) {
  if (win && !win.isDestroyed()) win.webContents.send(`lattice:${channel}`, payload);
}

function fromOurWindow(e: Electron.IpcMainInvokeEvent) {
  return win !== null && e.sender === win.webContents;
}

function registerIpc() {
  ipcMain.handle('lattice:call', async (e, method: string, args: unknown[]) => {
    if (!fromOurWindow(e)) throw new Error('forbidden');
    if (!ALLOWED.has(method)) throw new Error(t('Неизвестный метод {0}', method));
    const fn = (service as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
    const began = Date.now();
    try {
      return await fn.apply(service, Array.isArray(args) ? args : []);
    } catch (e) {
      // what failed stays in the journal, so the user can send it on
      service.note('err', `${method}: ${(e as Error).message}`);
      throw e;
    } finally {
      // a smoke run keeps the time of every call: a slow screen shows up in the trace
      if (smoke && Date.now() - began > 200) trace(`slow call ${method}: ${Date.now() - began} ms`);
    }
  });

  ipcMain.handle('lattice:downloads', (e, action: 'list' | 'pause' | 'resume' | 'cancel' | 'clear', id?: string) => {
    if (!fromOurWindow(e)) throw new Error('forbidden');
    const d = service.downloads;
    if (action === 'pause' && id) d.pause(id);
    if (action === 'resume' && id) d.resume(id);
    if (action === 'cancel' && id) d.cancel(id);
    if (action === 'clear') d.clearFinished();
    return d.list();
  });

  ipcMain.handle('lattice:dialog', async (e, kind: 'folder' | 'files' | 'collection-open' | 'collection-save' | 'backup-open' | 'backup-save' | 'exe' | 'report-save', defaultName?: string) => {
    if (!fromOurWindow(e) || !win) throw new Error('forbidden');
    if (kind === 'exe') {
      const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: t('Программы'), extensions: ['exe'] }] });
      return r.canceled ? null : r.filePaths[0];
    }
    if (kind === 'folder') {
      const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
      return r.canceled ? null : r.filePaths[0];
    }
    if (kind === 'files') {
      const r = await dialog.showOpenDialog(win, {
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: t('Моды'), extensions: ['zip', 'jar', 'dll', 'esp', 'esm', 'esl', 'pak', 'ba2', 'bsa'] }, { name: t('Все файлы'), extensions: ['*'] }],
      });
      return r.canceled ? null : r.filePaths;
    }
    if (kind === 'collection-open') {
      const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: t('Коллекции'), extensions: ['json', 'mrpack'] }] });
      return r.canceled ? null : r.filePaths[0];
    }
    if (kind === 'backup-open') {
      const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: t('Резервная копия Lattice'), extensions: ['json'] }] });
      return r.canceled ? null : r.filePaths[0];
    }
    if (kind === 'report-save') {
      const r = await dialog.showSaveDialog(win, { defaultPath: defaultName ?? 'lattice-report.txt', filters: [{ name: t('Текст'), extensions: ['txt'] }] });
      return r.canceled ? null : r.filePath;
    }
    const backup = kind === 'backup-save';
    const r = await dialog.showSaveDialog(win, { defaultPath: defaultName, filters: [{ name: backup ? t('Резервная копия Lattice') : t('Коллекция Lattice'), extensions: ['json'] }] });
    return r.canceled ? null : r.filePath;
  });

  ipcMain.handle('lattice:external', (e, url: string) => {
    if (!fromOurWindow(e)) throw new Error('forbidden');
    if (/^https:\/\//i.test(url)) return shell.openExternal(url);
  });

  // the icon of a game or launcher executable, for the game rail
  ipcMain.handle('lattice:icon', async (e, p: string) => {
    if (!fromOurWindow(e) || typeof p !== 'string' || !/\.exe$/i.test(p)) return null;
    const st = await fs.stat(p).catch(() => null);
    if (!st?.isFile()) return null;
    const img = await app.getFileIcon(p, { size: 'large' }).catch(() => null);
    return img && !img.isEmpty() ? img.toDataURL() : null;
  });

  ipcMain.handle('lattice:openPath', async (e, p: string) => {
    if (!fromOurWindow(e)) throw new Error('forbidden');
    const st = await fs.stat(p).catch(() => null);
    if (st?.isDirectory()) return shell.openPath(p);
  });

  ipcMain.handle('lattice:update', async (e, action: 'check' | 'download' | 'install' | 'snooze') => {
    if (!fromOurWindow(e)) throw new Error('forbidden');
    if (action === 'snooze') return service.updateSettings({ updateSnoozedUntil: Date.now() + 7 * 24 * 3600 * 1000 });
    if (!app.isPackaged) throw new Error(t('Обновления работают только в установленной версии'));
    if (action === 'check') {
      manualUpdateCheck = true;
      // a failed check reaches the window through the 'error' event
      await autoUpdater.checkForUpdates().catch(() => undefined);
    } else if (action === 'download') await autoUpdater.downloadUpdate();
    else if (action === 'install') autoUpdater.quitAndInstall();
  });

  ipcMain.handle('lattice:theme', (e, theme: 'dark' | 'light') => {
    if (!fromOurWindow(e) || !win) return;
    if (process.platform === 'win32') win.setTitleBarOverlay(OVERLAY[theme] ?? OVERLAY.dark);
  });
}

async function createWindow() {
  const theme = service.settings.theme;
  win = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 1060,
    minHeight: 640,
    backgroundColor: theme === 'light' ? '#f4f2ee' : '#0e0f10',
    title: 'Lattice',
    titleBarStyle: 'hidden',
    titleBarOverlay: OVERLAY[theme],
    show: !smoke,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      // the smoke run renders a hidden window and must not be paused
      backgroundThrottling: !smoke,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (ev, url) => {
    const dev = process.env.LATTICE_DEV_URL;
    if (!(dev && url.startsWith(dev)) && !url.startsWith('file://')) ev.preventDefault();
  });
  if (process.env.LATTICE_DEV_URL) await win.loadURL(process.env.LATTICE_DEV_URL);
  else await win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
}

/** Renders each screen offscreen, saves screenshots and exits. Uses a throwaway profile. */
async function runSmoke() {
  if (!win) return;
  const outDir = path.resolve(flag('out') ?? 'smoke');
  await fs.mkdir(outDir, { recursive: true });
  const log: string[] = [];
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  trace('smoke: seeding');
  const pack = flag('showcase');
  let show: Awaited<ReturnType<typeof seedShowcase>> | null = null;
  if (pack) {
    try {
      show = await seedShowcase(pack, log);
    } catch (e) {
      log.push(`showcase failed: ${(e as Error).stack}`);
    }
  } else try {
    const inst = path.join(app.getPath('userData'), 'minecraft-instance');
    await fs.mkdir(inst, { recursive: true });
    // an official launcher folder, as Lattice finds it when the game is added
    await fs.writeFile(path.join(inst, 'launcher_profiles.json'), JSON.stringify({ profiles: {}, settings: {} }));
    const game = await service.addGame('minecraft', inst, { gameVersion: '1.21.1', loader: 'fabric' });
    const profileId = game.activeProfileId;
    const plan = await service.planInstall(profileId, [
      { ref: { source: 'modrinth', projectId: 'YL57xq9U' }, title: 'Iris Shaders' },
      { ref: { source: 'modrinth', projectId: 'mOgUt4GM' }, title: 'Mod Menu' },
    ]);
    log.push(`plan ok=${plan.ok} install=${plan.install.map((i) => `${i.title}@${i.version.version}`).join(', ')} issues=${plan.issues.map((i) => i.message).join(' | ')}`);
    const res = await service.applyPlan(plan.id, true);
    log.push(`applied=${res.applied}`);
    const deployed = await fs.readdir(path.join(inst, 'mods')).catch(() => []);
    log.push(`deployed mods/: ${deployed.join(', ')}`);
    const report = await service.compat(profileId);
    log.push(`compat score=${report.score} errors=${report.errors} warnings=${report.warnings}`);
    for (const d of service.downloads.list()) log.push(`download ${d.filename}: ${d.state} ${d.size}B segs=${d.segments.length} verified=${d.verified}`);

    // Linked collections: «Аддон» builds on «Основа»; applying the addon must bring the base along.
    const base = service.createCollection(profileId, { name: 'Основа', version: '1.0.0', author: 'smoke', description: 'Оптимизация' });
    const addon = service.createCollection(profileId, {
      name: 'Аддон',
      version: '1.0.0',
      author: 'smoke',
      description: 'Поверх основы',
      requires: [{ collectionId: base.id, name: base.name, range: '^1.0.0' }],
    });
    const fresh = service.createProfile(game.id, 'Из коллекции', { gameVersion: '1.21.1', loader: 'fabric' });
    await service.switchProfile(game.id, fresh.id);
    const cplan = await service.planCollection(fresh.id, addon.id);
    log.push(`collection plan ok=${cplan.ok} chain=${cplan.collectionIds.length} install=${cplan.install.length} issues=${cplan.issues.map((i) => i.message).join(' | ')}`);
    await service.applyPlan(cplan.id);
    const after = service.state().profiles.find((p) => p.id === fresh.id)!;
    const creport = await service.compat(fresh.id);
    log.push(`collection applied: collections=${after.collections.length} mods=${Object.keys(after.mods).length} score=${creport.score}`);
    try {
      await service.removeCollectionFromProfile(fresh.id, base.id);
      log.push('collection guard: FAILED, base was removed under the addon');
    } catch (e) {
      log.push(`collection guard ok: ${(e as Error).message}`);
    }
    await service.switchProfile(game.id, profileId);
    // a collection made for another Minecraft: the card must say so before anything is downloaded
    const older = service.createCollection(profileId, { name: 'Старая сборка', version: '0.9.0', author: 'smoke', description: '1.20.1' });
    older.game = { ...older.game, gameVersion: '1.20.1' };

    if (process.argv.includes('--fixes')) {
      // start-up check: a deployed file goes missing, repair puts it back
      const victim = (await fs.readdir(path.join(inst, 'mods')))[0];
      await fs.rm(path.join(inst, 'mods', victim));
      const problems = await service.healthCheck();
      log.push(`health: ${problems.map((p) => `${p.id} fixable=${p.fixable}`).join(', ')}`);
      const fixed = await service.repair(problems.filter((p) => p.fixable).map((p) => p.id));
      const back = await fs.stat(path.join(inst, 'mods', victim)).then(() => true, () => false);
      log.push(`repair: fixed=${fixed.fixed.length} failed=${fixed.failed.length} file back=${back} problems now=${(await service.healthCheck()).length}`);
      // "Play": the Fabric loader goes into the official launcher's folder
      const note = await service.launchGame(game.id);
      const versions = await fs.readdir(path.join(inst, 'versions')).catch(() => []);
      const lp = JSON.parse(await fs.readFile(path.join(inst, 'launcher_profiles.json'), 'utf8')) as { profiles: Record<string, { lastVersionId: string }> };
      log.push(`launch: ${note.note} | versions=${versions.join(',')} | profile=${Object.values(lp.profiles).map((x) => x.lastVersionId).join(',')}`);
      // removal without traces, with the dependency choice
      const mm = Object.values(service.state().profiles.find((p) => p.id === profileId)!.mods).find((m) => /mod menu/i.test(m.title))!;
      await fs.mkdir(path.join(inst, 'config'), { recursive: true });
      await fs.writeFile(path.join(inst, 'config', 'modmenu.json'), '{}');
      const pv = service.previewRemoval(profileId, [mm.key], { withDeps: true, withDependents: false });
      log.push(`removal preview: remove=${pv.remove.length} deps=${pv.deps.map((d) => d.title).join(',')} dependents=${pv.dependents.length}`);
      const rm = await service.removeMods(profileId, [mm.key], { withDeps: true, withDependents: false, thorough: true });
      log.push(`removed=${rm.removed.length} leftovers=${rm.leftovers.map((l) => `${l.kind}:${path.basename(l.path)}`).join(', ')}`);
      const del = await service.deleteLeftovers(rm.leftovers.map((l) => l.path));
      log.push(`leftovers deleted=${del.deleted} freed=${del.freed} config gone=${!(await fs.stat(path.join(inst, 'config', 'modmenu.json')).catch(() => null))}`);
    }
  } catch (e) {
    log.push(`seed failed: ${(e as Error).stack}`);
  }
  if (process.argv.includes('--archives')) {
    // Packaging check: the 7-Zip binary must live outside the asar and the RAR wasm must load.
    try {
      const dir = path.join(app.getPath('userData'), 'arc-src');
      await fs.mkdir(path.join(dir, 'Pack'), { recursive: true });
      await fs.writeFile(path.join(dir, 'Pack', 'a.esp'), 'plugin');
      const out = path.join(app.getPath('userData'), 'pack.7z');
      await new Promise<void>((res, rej) =>
        execFile(sevenZip(), ['a', '-t7z', out, '*'], { cwd: dir, windowsHide: true }, (e) => (e ? rej(e) : res())),
      );
      log.push(`archives: 7z at ${sevenZip()} lists ${(await listArchive(out)).join(', ')}`);
      const fake = path.join(app.getPath('userData'), 'fake.rar');
      await fs.writeFile(fake, 'not a rar');
      await listArchive(fake).then(
        () => log.push('archives: rar unexpectedly accepted garbage'),
        (e) => log.push(`archives: rar decoder loaded, rejects garbage (${String((e as Error).message).slice(0, 60)})`),
      );
    } catch (e) {
      log.push(`archives failed: ${(e as Error).stack}`);
    }
  }
  if (process.argv.includes('--thunderstore')) {
    trace('smoke: thunderstore');
    try {
      const dir = path.join(app.getPath('userData'), 'valheim');
      await fs.mkdir(dir, { recursive: true });
      const vh = await service.addGame('valheim', dir);
      const plan = await service.planInstall(vh.activeProfileId, [{ ref: { source: 'thunderstore', projectId: 'ValheimModding-Jotunn' }, title: 'Jotunn' }]);
      log.push(`valheim plan ok=${plan.ok} install=${plan.install.map((i) => `${i.title}@${i.version.version}`).join(', ')} issues=${plan.issues.map((i) => i.message).join(' | ')}`);
      await service.applyPlan(plan.id, true);
      const walk = async (d: string, rel = ''): Promise<string[]> =>
        (await fs.readdir(d, { withFileTypes: true })).flatMap((e) => (e.isDirectory() ? [] : [`${rel}${e.name}`])).concat(
          ...(await Promise.all((await fs.readdir(d, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => walk(path.join(d, e.name), `${rel}${e.name}/`)))),
        );
      const files = await walk(dir);
      log.push(`valheim deployed ${files.length} files: ${files.filter((f) => /winhttp|plugins\/.+\.dll$/i.test(f)).slice(0, 8).join(', ')}`);
      const report = await service.compat(vh.activeProfileId);
      log.push(`valheim compat score=${report.score} errors=${report.errors}`);
    } catch (e) {
      log.push(`thunderstore failed: ${(e as Error).stack}`);
    }
  }
  // --ts-games=repo,peak: games from Thunderstore's list, end to end — the most downloaded mod of each
  // is planned, downloaded and laid out, and the loader must land where the game starts it
  for (const id of (flag('ts-games') ?? '').split(',').filter(Boolean)) {
    trace(`smoke: thunderstore game ${id}`);
    try {
      const def = service.gameDefs().find((d) => d.id === id);
      if (!def) throw new Error(`no such game: ${id}`);
      const dir = path.join(app.getPath('userData'), 'ts', id);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, def.exe![0]), '');
      const g = await service.addGame(id, dir);
      const p = service.state().profiles.find((x) => x.id === g.activeProfileId)!;
      const hits = (await service.search({ source: 'thunderstore', text: '', ctx: p.context, limit: 12 })).hits;
      const pick = hits.find((h) => !isBepInExPack(h.ref.projectId) && h.kind !== 'modpack');
      if (!pick) throw new Error(`nothing to install among ${hits.length} hits`);
      const plan = await service.planInstall(g.activeProfileId, [{ ref: pick.ref, title: pick.title }]);
      await service.applyPlan(plan.id, true);
      const files = await listTree(dir);
      const report = await service.compat(g.activeProfileId);
      log.push(
        `${def.name}: «${pick.title}» plan ok=${plan.ok} installs=${plan.install.map((i) => i.version.ref.projectId).join(', ')} | files=${files.length} loader=${files.some((f) => /^winhttp\.dll$/i.test(f))} core=${files.some((f) => /^BepInEx\/core\/BepInEx[^/]*\.dll$/i.test(f))} plugins=${files.filter((f) => /^BepInEx\/plugins\/.+\.dll$/i.test(f)).length} | score=${report.score} errors=${report.errors}`,
      );
      for (const i of [...plan.issues, ...report.issues].filter((x) => x.severity !== 'info')) log.push(`    [${i.severity}] ${i.code}: ${i.message}`);
    } catch (e) {
      log.push(`thunderstore game ${id} failed: ${(e as Error).stack}`);
    }
  }
  if (process.argv.includes('--light')) service.updateSettings({ theme: 'light' });
  send('state', service.state());
  const routes = (flag('routes') ?? 'home,mods,discover,graph,collections,downloads,snapshots,settings').split(',');
  win.setSize(1400, 880);
  const js = (code: string) => win!.webContents.executeJavaScript(code);
  // a hidden window hands out the frame it drew last: the first capture makes it draw, the second one is the picture
  const shot = async (name: string) => {
    await win!.webContents.capturePage();
    await wait(150);
    await fs.writeFile(path.join(outDir, `${name}.png`), (await win!.webContents.capturePage()).toPNG());
  };
  if (show) {
    // pictures for the README: no notifications over them, and the window has caught up with the seeding
    await win.webContents.insertCSS('.toasts { display: none !important; }');
    await wait(2500);
  }
  trace(`smoke: seeded, ${log.length} log lines`);
  for (const r of routes) {
    trace(`smoke: capture ${r}`);
    await win.webContents.executeJavaScript(`location.hash = '#/${r}'`);
    await wait(r === 'discover' ? 4000 : 1500);
    await shot(r);
    // the graph from far away: names give way to the overview
    if (r === 'graph') {
      for (const [part, presses] of [['far', 4], ['farther', 9]] as const) {
        await win.webContents.executeJavaScript(
          `(() => { const el = document.querySelector('.graph-wrap'); el.focus(); for (let i = 0; i < ${presses}; i++) el.dispatchEvent(new KeyboardEvent('keydown', { key: '-', bubbles: true })); })()`,
        );
        await wait(600);
        await shot(`${r}-${part}`);
      }
    }
    // long screens: also the middle and the end
    if (r === 'settings') {
      for (const [part, at] of [['2', 0.5], ['3', 0.8], ['4', 1]] as const) {
        await win.webContents.executeJavaScript(
          `document.querySelectorAll('*').forEach((e) => { if (e.scrollHeight > e.clientHeight + 40 && getComputedStyle(e).overflowY !== 'visible') e.scrollTop = (e.scrollHeight - e.clientHeight) * ${at}; })`,
        );
        await wait(600);
        await shot(`${r}-${part}`);
      }
    }
  }
  if (show) {
    trace('smoke: showcase captures');
    try {
      // a library many mods stand on, picked on the graph
      await js(`location.hash = '#/graph'`);
      await wait(1200);
      await js(`document.querySelector('g.graph-node[aria-label^="Cloth Config"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
      await wait(700);
      await shot('graph-picked');
      // the command palette and the journal, over the Minecraft pack
      await js(`location.hash = '#/mods'`);
      await wait(800);
      await js(`document.querySelector('.palette-open').click()`);
      await wait(600);
      await shot('palette');
      await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))`);
      await js(`document.querySelector('.statusbar-btn').click()`);
      await wait(800);
      await shot('journal');
      await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
      // the list of games, searched
      await js(`document.querySelector('.rail > .rail-btn:not(.solid)').click()`);
      await wait(2500);
      await js(`(() => { const el = document.querySelector('.modal .search input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'su'); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await wait(700);
      await shot('add-game');
      await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
      // Cyberpunk: what the content checks say, then an archive that offers variants
      service.setActiveGame(show.cp.id);
      send('state', service.state());
      for (const r of ['home', 'mods']) {
        await js(`location.hash = '#/${r}'`);
        await wait(1800);
        await shot(`cyberpunk-${r}`);
      }
      const plan = await service.importLocal(show.cp.activeProfileId, [show.variants]);
      send('plan', plan);
      await wait(900);
      await js(`document.querySelector('.modal .modal-foot .btn.primary').click()`);
      await wait(3000);
      await shot('variants');
    } catch (e) {
      log.push(`showcase captures failed: ${(e as Error).stack}`);
    }
  }
  await fs.writeFile(path.join(outDir, 'log.txt'), log.join('\n'));
  await service.store.flush();
  app.exit(0);
}

/**
 * A library worth a screenshot: a real Minecraft pack and a Cyberpunk folder
 * with mods packed the ways people pack them. Seeds once per --home folder.
 */
async function seedShowcase(pack: string, log: string[]) {
  const root = app.getPath('userData');
  const zip = async (name: string, files: Record<string, string>) => {
    const dir = path.join(root, 'showcase-src', name);
    for (const [rel, body] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), body);
    }
    const out = path.join(root, 'showcase-src', `${name}.zip`);
    await fs.rm(out, { force: true });
    await new Promise<void>((res, rej) => execFile(sevenZip(), ['a', '-tzip', out, '*'], { cwd: dir, windowsHide: true }, (e) => (e ? rej(e) : res())));
    return out;
  };
  const variants = await zip('Rain Overhaul 1.4', {
    'Option A - Light Rain/archive/pc/mod/rain_light.archive': 'a',
    'Option B - Heavy Rain/archive/pc/mod/rain_heavy.archive': 'b',
    'Option C - Storms/archive/pc/mod/rain_storm.archive': 'c',
    'readme.txt': 'Pick one.',
  });
  let mc = service.state().games.find((g) => g.defId === 'minecraft');
  let cp = service.state().games.find((g) => g.defId === 'cyberpunk2077');
  if (!mc) {
    const inst = path.join(root, 'minecraft-instance');
    await fs.mkdir(inst, { recursive: true });
    await fs.writeFile(path.join(inst, 'launcher_profiles.json'), JSON.stringify({ profiles: {}, settings: {} }));
    mc = await service.addGame('minecraft', inst, { gameVersion: '1.20.1', loader: 'fabric' });
    const c = await service.importCollectionFile(pack);
    const plan = await service.planCollection(mc.activeProfileId, c.id);
    log.push(`showcase pack: ${c.name}, ${c.mods.length} mods, plan ok=${plan.ok}`);
    await service.applyPlan(plan.id, true);
  }
  if (!cp) {
    const dir = path.join(root, 'Cyberpunk 2077');
    await fs.mkdir(path.join(dir, 'bin', 'x64'), { recursive: true });
    await fs.writeFile(path.join(dir, 'bin', 'x64', 'Cyberpunk2077.exe'), '');
    cp = await service.addGame('cyberpunk2077', dir);
    const plan = await service.importLocal(cp.activeProfileId, [
      // loose files: the game reads them only from archive/pc/mod
      await zip('Night City Lights 1.2', { 'lights_main.archive': 'x', 'lights_dlc.archive': 'x' }),
      // a script mod for a framework that is not installed
      await zip('Quick Hack HUD 0.9', { 'bin/x64/plugins/cyber_engine_tweaks/mods/QuickHackHUD/init.lua': '-- hud' }),
      // a wrapper folder, two levels deep
      await zip('Street Wear Pack 2.0', {
        'Street Wear Pack 2.0/Main/archive/pc/mod/streetwear.archive': 'x',
        'Street Wear Pack 2.0/Main/archive/pc/mod/streetwear.xl': 'x',
      }),
    ]);
    await service.applyPlan(plan.id, true);
  }
  const report = await service.compat(mc.activeProfileId);
  log.push(`showcase: minecraft score=${report.score} errors=${report.errors} warnings=${report.warnings}`);
  // the same library is photographed in several languages: the default profile name follows the language
  for (const p of service.state().profiles) service.updateProfile(p.id, { name: t('Основной') });
  service.setActiveGame(mc.id);
  return { mc, cp, variants };
}

// ---------- nxm:// links ("Mod Manager Download" on nexusmods.com)

const pendingNxm: string[] = [];
const nxmArg = (argv: string[]) => argv.find((a) => /^nxm:\/\//i.test(a));

function openNxm(url: string) {
  if (!service || !win) {
    pendingNxm.push(url);
    return;
  }
  if (win.isMinimized()) win.restore();
  win.focus();
  service.handleNxm(url).catch((e) => send('toast', { kind: 'err', text: `Nexus: ${(e as Error).message}` }));
}

// One running instance: a second launch (from an nxm:// link) hands its link over.
// the uninstaller runs "Lattice.exe --purge-all" to take Lattice's mods out of every game folder
const purgeAll = process.argv.includes('--purge-all');
if (!smoke && !purgeAll && !app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', (_e, argv) => {
  const url = nxmArg(argv);
  if (url) openNxm(url);
  else win?.focus();
});
app.on('open-url', (e, url) => {
  e.preventDefault();
  openNxm(url);
});
const startNxm = nxmArg(process.argv);
if (startNxm) pendingNxm.push(startNxm);

/** Registers Lattice for nxm:// only while the user has it switched on. */
let nxmRegistered: boolean | null = null;
function syncNxmProtocol(on: boolean) {
  if (smoke || nxmRegistered === on) return;
  nxmRegistered = on;
  const args: [string, string?, string[]?] = process.defaultApp ? ['nxm', process.execPath, [path.resolve(process.argv[1] ?? '.')]] : ['nxm'];
  if (on) app.setAsDefaultProtocolClient(...args);
  else if (app.isDefaultProtocolClient(...args)) app.removeAsDefaultProtocolClient(...args);
}

// ---------- app updates from GitHub Releases

let manualUpdateCheck = false;

function setupUpdates() {
  if (smoke || !app.isPackaged) return;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on('update-available', (info) => {
    // "not for 7 days" holds for the automatic check at start, not for a check the user asked for
    if (!manualUpdateCheck && (service.settings.updateSnoozedUntil ?? 0) > Date.now()) return;
    const notes = typeof info.releaseNotes === 'string' ? info.releaseNotes.replace(/<[^>]+>/g, '').trim() : '';
    send('update', { state: 'available', version: info.version, notes: notes.slice(0, 1200) });
  });
  autoUpdater.on('update-not-available', () => {
    if (manualUpdateCheck) send('update', { state: 'none' });
  });
  autoUpdater.on('download-progress', (p) => send('update', { state: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (info) => send('update', { state: 'ready', version: info.version }));
  autoUpdater.on('error', (err) => {
    // a check the user asked for gets a dialog; the one at start only says Lattice works offline
    if (manualUpdateCheck) send('update', { state: 'error', error: err.message });
    else send('update', { state: 'offline', error: err.message });
  });
  setTimeout(() => void autoUpdater.checkForUpdates().catch(() => undefined), 5000);
}

// ---------- starting games

/** Runs a launch target the service asked for, after checking it is one Lattice may start. */
async function launch(target: LaunchTarget) {
  if (smoke) return void trace(`smoke: would launch ${JSON.stringify(target)}`);
  if (target.kind === 'steam') {
    if (!/^\d+$/.test(target.appId)) throw new Error('bad app id');
    await shell.openExternal(`steam://rungameid/${target.appId}`);
    return;
  }
  if (target.kind === 'url') {
    // Epic Games starts its games by link only
    if (!/^com\.epicgames\.launcher:\/\/apps\/[\w%.-]+\?action=launch&silent=true$/.test(target.url)) throw new Error('bad url');
    await shell.openExternal(target.url);
    return;
  }
  const exe = path.resolve(target.path);
  const same = (a: string, b: string) => path.resolve(a).toLowerCase() === b.toLowerCase();
  const inGame = service.state().games.some((g) => exe.toLowerCase().startsWith(path.resolve(g.installPath).toLowerCase() + path.sep));
  // a launcher Lattice found itself through the Start menu or its install folder
  const isLauncher = /^(MinecraftLauncher|Minecraft)\.exe$/i.test(path.basename(exe)) || service.launcherExecutables().some((l) => same(l, exe));
  if (!/\.exe$/i.test(exe) || !(inGame || isLauncher)) throw new Error(t('Этот файл Lattice запускать не будет'));
  const args = target.args ?? [];
  if (args.some((a) => !/^[^\0\r\n"]{1,200}$/.test(a))) throw new Error('bad arguments');
  const st = await fs.stat(exe).catch(() => null);
  if (!st?.isFile()) throw new Error(t('Не найден {0}', exe));
  spawn(exe, args, { cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: false }).unref();
}

/**
 * Language on first start: the one picked in the installer (it leaves the
 * Windows language id next to the app), otherwise the system language.
 */
async function firstRunLanguage(): Promise<Lang> {
  if (app.isPackaged) {
    const lcid = Number((await fs.readFile(path.join(process.resourcesPath, 'installer-language'), 'utf8').catch(() => '')).trim());
    const picked = langFromLcid(lcid);
    if (picked) return picked;
  }
  return langFromLocale(app.getPreferredSystemLanguages()[0] ?? app.getLocale());
}

/** Secrets at rest go through the OS keychain when it is available. */
const osSecrets = {
  encrypt: (s: string) => `os:${safeStorage.encryptString(s).toString('base64')}`,
  decrypt: (s: string) =>
    s.startsWith('os:') ? safeStorage.decryptString(Buffer.from(s.slice(3), 'base64')) : Buffer.from(s.replace(/^b64:/, ''), 'base64').toString('utf8'),
};

app.whenReady().then(async () => {
  trace('ready');
  const userData = app.getPath('userData');
  service = new Service(
    path.join(userData, 'state.json'),
    path.join(userData, 'data'),
    osSecrets,
    (url) => {
      if (/^https:\/\/www\.nexusmods\.com\//.test(url)) return shell.openExternal(url);
    },
    launch,
    { ...systemEnv((lnk) => {
      try {
        return shell.readShortcutLink(lnk).target || null;
      } catch {
        return null;
      }
    }), downloadsDir: app.getPath('downloads') },
  );
  if (purgeAll) {
    if (service.store.recovered || service.store.unreadable) {
      app.exit(1);
      return;
    }
    let failed = false;
    try {
      for (const game of service.state().games) {
        try {
          await service.purge(game.id);
        } catch (error) {
          failed = true;
          service.note('err', String(error));
        }
      }
      const deployDir = path.join(service.settings.dataRoot, 'deploy');
      const records = await fs.readdir(deployDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
      for (const entry of records) {
        if (entry.isDirectory() && (await remainingBackups(path.join(deployDir, entry.name, 'backup'))).length) failed = true;
      }
      await service.store.flush();
    } catch {
      failed = true;
    }
    app.exit(failed ? 1 : 0);
    return;
  }
  service.on('state', (s) => {
    send('state', s);
    syncNxmProtocol(s.settings.handleNxm);
  });
  service.on('toast', (toast) => send('toast', toast));
  service.on('deployed', (d) => send('deployed', d));
  service.on('plan', (p) => send('plan', p));
  service.on('nexus', (n) => send('nexus', n));
  service.downloads.on('update', (list) => send('downloads', list));
  syncNxmProtocol(service.settings.handleNxm);
  const smokeLang = process.argv.find((a) => a.startsWith('--lang='))?.slice(7) as Lang | undefined;
  if (smokeLang && LANGS.some((l) => l.id === smokeLang)) service.updateSettings({ language: smokeLang });
  else if (!service.settings.language) service.updateSettings({ language: await firstRunLanguage() });
  registerIpc();
  if (smoke) {
    app.on('render-process-gone', (_e, _wc, d) => trace(`renderer gone: ${d.reason}`));
  }
  await createWindow().catch((e) => trace(`createWindow failed: ${(e as Error).message}`));
  trace('window loaded');
  for (const url of pendingNxm.splice(0)) openNxm(url);
  setupUpdates();
  // what a crash or a quick exit left in the cache, a little after the window is up
  if (!smoke) setTimeout(() => void service.cleanupOnStart().catch((e) => trace(`cleanup: ${(e as Error).message}`)), 15_000);
  if (smoke) void runSmoke().catch((e) => trace(`smoke failed: ${(e as Error).stack}`));
});

app.on('window-all-closed', async () => {
  await service?.store.flush();
  app.quit();
});
