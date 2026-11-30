import { describe, expect, it } from 'vitest';
import { GAME_DEFS } from '../electron/core/games';
import catalogue from '../electron/core/nexus-games.json';
import ayaka from '../electron/core/ayaka-games.json';
import workshop from '../electron/core/modworkshop-games.json';
import { planLayout } from '../electron/core/layout';
import { modOrigin, MOD_SITES } from '../shared/web-mods';
import { parseNexusUrl } from '../electron/core/sources/nexus';

describe('external game catalogues', () => {
  it('can address every Nexus game by its own numeric ID, including games sharing a domain', () => {
    const byId = new Map(GAME_DEFS.map(def => [def.nexusGameId, def]));
    expect(new Set(GAME_DEFS.map(d => d.id)).size).toBe(GAME_DEFS.length);
    for (const row of catalogue.games) {
      const def = byId.get(row.id);
      expect(def?.nexusDomain, row.name).toBe(row.domain);
      expect(def?.sources).toContain('nexus');
      expect(parseNexusUrl(`nexus://${row.domain}/1/2`)?.domain).toBe(row.domain.toLowerCase());
    }
  });

  it('exposes every imported game page under its original host', () => {
    for (const [site, rows] of [['AyakaMods', ayaka], ['ModWorkshop', workshop]] as const) {
      const linked = new Set(GAME_DEFS.map(d => d.webPages?.[site]));
      for (const row of rows) {
        const url = new URL(row.path, MOD_SITES[site]).href;
        expect(linked.has(url), row.name).toBe(true);
        expect(modOrigin(site, url)?.page).toBe(url);
      }
    }
    expect(modOrigin('AyakaMods', 'https://mod.io/g')).toBeNull();
    expect(modOrigin('mod.io', 'https://mod.io/g/demo/m/example?token=x#details')?.page).toBe('https://mod.io/g/demo/m/example');
  });

  it('asks for a destination for every generic catalogue game and keeps the selected structure', () => {
    for (const def of GAME_DEFS.filter(d => d.catalog && d.kind === 'generic')) {
      const names = ['Wrapper/model.dat'];
      expect(planLayout(def, names, 'Demo').ask?.reason, def.id).toBe('unknown');
      const chosen = planLayout(def, names, 'Demo', { roots: ['Wrapper/'], dest: 'Content/Mods' });
      expect(chosen.map.get(names[0]), def.id).toBe('Content/Mods/model.dat');
    }
    const def = GAME_DEFS.find(d => d.nexusDomain === 'mindustry')!;
    for (const dest of ['../elsewhere', 'D:/data', '/absolute', '__game_root__', 'dir/CON']) {
      expect(() => planLayout(def, ['model.dat'], 'Demo', { roots: [''], dest })).toThrow();
    }
  });
});
