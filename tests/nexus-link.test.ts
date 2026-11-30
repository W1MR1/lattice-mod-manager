import { afterEach, expect, it, vi } from 'vitest';
import { NexusSource } from '../electron/core/sources/nexus';

afterEach(() => vi.unstubAllGlobals());

it('finds a pasted Nexus mod page without a key and keeps the selected game ID', async () => {
  const calls: Record<string, unknown>[] = [];
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    expect(new Headers(init.headers).has('apikey')).toBe(false);
    const body = JSON.parse(String(init.body));
    calls.push(body.variables);
    const mod = { modId: 42, gameId: 180, name: 'Test' };
    if (body.query.includes('mods(filter:')) return Response.json({ data: { mods: { totalCount: 1, nodes: [mod] } } });
    expect(body.query).toContain('mod(gameId:');
    return Response.json({ data: { mod } });
  });
  vi.stubGlobal('fetch', fetcher);
  const nexus = new NexusSource(() => undefined, () => 'neverwinter', () => 180);
  const ctx = { gameDefId: 'nexus-180' };
  const page = 'https://www.nexusmods.com/neverwinter/mods/42?tab=files';
  const query = { source: 'nexus' as const, text: page, ctx };
  const result = await nexus.search(query);
  expect(result.hits[0].ref.projectId).toBe('neverwinter/42');
  expect(calls[0]).toMatchObject({ filter: { gameId: [{ value: '180' }], modId: [{ value: '42' }] } });
  expect((await nexus.project(result.hits[0].ref, ctx))?.title).toBe('Test');
  expect(calls[1]).toEqual({ gameId: 180, modId: 42 });
  expect((await nexus.search({ ...query, text: page.replace('neverwinter', 'valheim') })).hits).toEqual([]);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
