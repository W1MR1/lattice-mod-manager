import { afterEach, expect, it, vi } from 'vitest';
import type { CompatReport } from '../shared/types';
import { profile } from './fixtures';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('reads the game log again on focus and keeps it when an older check finishes later', async () => {
  vi.useFakeTimers();
  const before: CompatReport = { score: 100, errors: 0, warnings: 0, issues: [], order: [], dependents: {} };
  const after: CompatReport = { ...before, log: { file: 'LogOutput.log', at: new Date().toISOString(), loaders: ['BepInEx'], loaded: 1, failed: 0, stale: false } };
  let finishFirst!: (report: CompatReport) => void;
  const pending = new Promise<CompatReport>((resolve) => { finishFirst = resolve; });
  const compat = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(after);
  const p = profile();
  const state = { games: [{ id: p.gameId, activeProfileId: p.id }], profiles: [p], settings: { theme: 'dark' } };
  const window = Object.assign(new EventTarget(), {
    lattice: {
      call: async (method: string, ...args: unknown[]) => {
        if (method === 'compat') return compat(...args);
        if (method === 'state') return state;
        return [];
      },
      downloads: async () => [], on: vi.fn(), setTheme: vi.fn(),
    },
  });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', { documentElement: { dataset: {} } });
  vi.stubGlobal('location', { hash: '' });
  const { useUI } = await import('../src/store');
  await useUI.getState().init();
  expect(compat).toHaveBeenCalledOnce();

  window.dispatchEvent(new Event('focus'));
  await vi.runAllTimersAsync();
  expect(compat).toHaveBeenNthCalledWith(2, p.id);
  expect(useUI.getState().report).toEqual(after);
  finishFirst(before);
  await vi.runAllTimersAsync();
  expect(useUI.getState().report).toEqual(after);
});
