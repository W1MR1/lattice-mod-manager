import { create } from 'zustand';
import type { AppState, CompatReport, DownloadView, GameDef, HealthProblem, InstallPlan, ManagedGame, Profile } from '../shared/types';
import { api, bridge, type UpdateEvent } from './api';
import { setLang, type Lang } from '../shared/i18n';
import { t } from '../shared/i18n';

export type Route = 'home' | 'mods' | 'discover' | 'graph' | 'collections' | 'downloads' | 'snapshots' | 'settings';
export const ROUTES: Route[] = ['home', 'mods', 'discover', 'graph', 'collections', 'downloads', 'snapshots', 'settings'];

export interface ToastItem {
  id: number;
  kind: 'ok' | 'err' | 'info';
  text: string;
  /** one-click return to the snapshot taken before the change */
  undo?: { label: string; snapshotId: string };
}

interface UI {
  ready: boolean;
  state: AppState | null;
  defs: GameDef[];
  downloads: DownloadView[];
  route: Route;
  selected: string | null;
  report: CompatReport | null;
  plan: InstallPlan | null;
  planning: string | null;
  addGameOpen: boolean;
  toasts: ToastItem[];
  /** search text handed to Discover from elsewhere */
  discoverText: string | null;
  /** problems found by the start-up check, shown once */
  health: HealthProblem[] | null;
  /** the mod whose archive variants are being picked again */
  relayout: string | null;
  /** the command palette (Ctrl+K) and the journal window */
  paletteOpen: boolean;
  journalOpen: boolean;
  /** errors shown since the journal was last opened */
  unreadErrors: number;
  update: UpdateEvent | null;
  checkHealth(manual?: boolean): Promise<void>;
  init(): Promise<void>;
  go(r: Route): void;
  select(key: string | null): void;
  toast(kind: ToastItem['kind'], text: string, undo?: ToastItem['undo']): void;
  dismiss(id: number): void;
  refreshCompat(): Promise<void>;
  /** Shows the plan sheet for a plan being built. */
  openPlan(label: string, build: () => Promise<InstallPlan | null>): Promise<void>;
  closePlan(): void;
  setAddGame(open: boolean): void;
  /** Runs an action and turns errors into toasts. */
  run<T>(fn: () => Promise<T>, ok?: string): Promise<T | undefined>;
}

let toastSeq = 0;
let compatTimer: ReturnType<typeof setTimeout> | null = null;
let compatRequest = 0;

const routeFromHash = (): Route => {
  const h = location.hash.replace(/^#\/?/, '') as Route;
  return ROUTES.includes(h) ? h : 'home';
};

export const useUI = create<UI>((set, get) => ({
  ready: false,
  state: null,
  defs: [],
  downloads: [],
  route: routeFromHash(),
  selected: null,
  report: null,
  plan: null,
  planning: null,
  addGameOpen: false,
  toasts: [],
  health: null,
  relayout: null,
  paletteOpen: false,
  journalOpen: false,
  unreadErrors: 0,
  update: null,
  discoverText: null,

  async checkHealth(manual) {
    try {
      const problems = await api.healthCheck();
      if (problems.length) set({ health: problems });
      else if (manual) get().toast('ok', t('Проверка целостности: всё в порядке'));
    } catch (e) {
      if (manual) get().toast('err', (e as Error).message);
    }
  },

  async init() {
    const [state, defs, downloads] = await Promise.all([api.state(), api.gameDefs(), bridge.downloads('list')]);
    applyLang(state.settings.language);
    set({ state, defs, downloads, ready: true });
    applyTheme(state.settings.theme);
    bridge.on(
      'state',
      latest((s) => {
        const prev = get().state?.settings.theme;
        // before the state lands, so the next render already speaks the new language
        if (s.settings.language !== get().state?.settings.language) applyLang(s.settings.language);
        // another game or profile: its score is not known yet, and the old one must not stand in for it
        const moved = activeProfile(s)?.id !== activeProfile(get().state)?.id;
        set(moved ? { state: s, report: null, selected: null } : { state: s });
        if (prev !== s.settings.theme) applyTheme(s.settings.theme);
        scheduleCompat();
      }),
    );
    bridge.on(
      'downloads',
      latest((d) => set({ downloads: d })),
    );
    bridge.on('toast', (t) => get().toast(t.kind, t.text, t.undo));
    // an nxm:// link from nexusmods.com arrives as a ready plan
    bridge.on('plan', (p) => set({ plan: p, planning: null }));
    bridge.on('update', (u) => set({ update: u }));
    window.addEventListener('hashchange', () => set({ route: routeFromHash() }));
    // Games write their logs outside Lattice while the player is away.
    window.addEventListener('focus', scheduleCompat);
    void get().refreshCompat();
    void get().checkHealth();
  },

  go(r) {
    if (location.hash !== `#/${r}`) location.hash = `#/${r}`;
    set({ route: r });
  },

  select(key) {
    set({ selected: key });
  },

  toast(kind, text, undo) {
    const id = ++toastSeq;
    set((s) => ({ toasts: [...s.toasts.slice(-3), { id, kind, text, undo }], unreadErrors: s.unreadErrors + (kind === 'err' ? 1 : 0) }));
    // a toast that offers undo stays long enough to use it
    setTimeout(() => get().dismiss(id), kind === 'err' ? 9000 : undo ? 10000 : 4500);
  },

  dismiss(id) {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },

  async refreshCompat() {
    const request = ++compatRequest;
    const p = activeProfile(get().state);
    if (!p) return set({ report: null });
    try {
      const report = await api.compat(p.id);
      if (request === compatRequest && activeProfile(get().state)?.id === p.id) set({ report });
    } catch {
      /* keep previous report */
    }
  },

  async openPlan(label, build) {
    set({ planning: label, plan: null });
    try {
      const plan = await build();
      if (get().planning !== label) return; // closed while building
      set({ plan, planning: null });
    } catch (e) {
      set({ planning: null });
      get().toast('err', (e as Error).message);
    }
  },

  closePlan() {
    const open = get().plan;
    if (open) void api.discardPlan(open.id).catch(() => undefined);
    set({ plan: null, planning: null });
  },

  setAddGame(open) {
    set({ addGameOpen: open });
  },

  async run(fn, ok) {
    try {
      const r = await fn();
      if (ok) get().toast('ok', ok);
      return r;
    } catch (e) {
      get().toast('err', (e as Error).message);
      return undefined;
    }
  },
}));

/**
 * A big install sends hundreds of full lists in a row. Each one would redraw
 * the whole window and the picture would fall seconds behind; only the newest
 * matters, so the ones that arrive within a frame of each other are skipped.
 */
function latest<T>(apply: (v: T) => void): (v: T) => void {
  let pending: T;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let done = -Infinity;
  const now = (v: T) => {
    apply(v);
    // counted from the end of the redraw: a slow redraw must not let the next one start at once
    done = performance.now();
  };
  return (v) => {
    pending = v;
    if (timer) return;
    const wait = done + 16 - performance.now();
    // a lone update is shown at once; only a burst waits for its last one
    if (wait <= 0) return now(v);
    timer = setTimeout(() => {
      timer = null;
      now(pending);
    }, wait);
  };
}

function scheduleCompat() {
  if (compatTimer) clearTimeout(compatTimer);
  compatTimer = setTimeout(() => void useUI.getState().refreshCompat(), 120);
}

function applyLang(l: Lang | undefined) {
  setLang(l ?? 'en');
  document.documentElement.lang = l ?? 'en';
}

function applyTheme(t: 'dark' | 'light') {
  document.documentElement.dataset.theme = t;
  void bridge.setTheme(t);
}

export function activeGame(s: AppState | null): ManagedGame | undefined {
  if (!s) return undefined;
  return s.games.find((g) => g.id === s.activeGameId) ?? s.games[0];
}

export function activeProfile(s: AppState | null): Profile | undefined {
  const g = activeGame(s);
  return g ? s!.profiles.find((p) => p.id === g.activeProfileId) : undefined;
}

export function useActive() {
  const state = useUI((s) => s.state);
  const defs = useUI((s) => s.defs);
  const game = activeGame(state);
  const profile = activeProfile(state);
  const def = game ? defs.find((d) => d.id === game.defId) : undefined;
  return { state, game, profile, def };
}
