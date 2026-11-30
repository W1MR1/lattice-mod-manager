// Browser downloads keep their original page alongside the user's local archive.
export const MOD_SITES = {
  AyakaMods: 'https://ayakamods.com/',
  ModWorkshop: 'https://modworkshop.net/games',
  'mod.io': 'https://mod.io/g',
} as const;

export type ModSite = keyof typeof MOD_SITES;
export interface ModOrigin { site: ModSite; page: string }

export function modOrigin(site: ModSite, page: string): ModOrigin | null {
  if (!Object.hasOwn(MOD_SITES, site)) return null;
  try {
    const home = new URL(MOD_SITES[site]);
    const url = new URL(page.trim() || home.href);
    if (url.protocol !== 'https:' || url.hostname.replace(/^www\./, '') !== home.hostname || url.port || url.username || url.password) return null;
    return { site, page: home.origin + url.pathname };
  } catch {
    return null;
  }
}

// An empty destination is the selected game directory. Nested paths are relative to it.
export function validModFolder(folder: string): boolean {
  if (!folder) return true;
  return folder.replace(/\\/g, '/').split('/').every(part =>
    !!part && !/[. ]$/.test(part) && !/[<>:"|?*\x00-\x1f]/.test(part) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) && part.toLowerCase() !== '__game_root__');
}
