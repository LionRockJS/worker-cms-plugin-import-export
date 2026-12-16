import { afterEach, expect, it, vi } from 'vitest';
import { CmsClient } from '../src/cms';

const cms = new CmsClient({ CMS_URL: 'https://cms.local', PLUGIN_SECRET: 'test' });
afterEach(() => vi.unstubAllGlobals());

it('bounds encoded lookup paths and preserves all contact IDs and slugs', async () => {
  const ids = Array.from({ length: 158 }, (_, i) => 10000000000000 + i);
  const slugs = ids.map((_, i) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0'));
  slugs.push('香港'.repeat(60));
  const urls: URL[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    urls.push(new URL(input));
    return Response.json({ pages: [{ id: urls.length }] });
  });
  const pages = await cms.lookup('contact', ids, slugs, { includeTags: true });
  expect(pages.length).toBe(urls.length);
  expect(urls.length).toBeGreaterThan(1);
  for (const url of urls) {
    expect(url.href.length).toBeLessThan(4096);
    expect(url.searchParams.get('include_tags')).toBe('1');
    expect(url.searchParams.get('page_type')).toBe('contact');
  }
  const values = (key: string) => urls.flatMap(url => url.searchParams.get(key)?.split(',') ?? []);
  expect(values('ids')).toEqual(ids.map(String));
  expect(values('slugs')).toEqual(slugs);
});

it('retries a 414 with smaller requests and stops at a single key', async () => {
  const fetcher = vi.fn(async () => new Response('Too large', { status: 414 }));
  vi.stubGlobal('fetch', fetcher);
  await expect(cms.lookup('contact', [1], ['a'])).rejects.toMatchObject({ status: 414 });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('refreshes recent contacts including timestamp ties and rescans after deletion', async () => {
  const snapshot = {};
  const contacts = Array.from({ length: 1200 }, (_, i) => ({
    id: i + 1, updated_at: i < 2 ? '2026-12-16 12:00:00' : '2026-12-15 12:00:00',
    lect: { first_name: { en: 'Original' }, phone: 'private' },
  }));
  const offsets: number[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    const offset = Number(new URL(input).searchParams.get('offset'));
    offsets.push(offset);
    return Response.json({ pages: contacts.slice(offset, offset + 500), total: offset ? -1 : contacts.length });
  });
  const read = () => cms.listAll('contact', { snapshot });
  expect(await read()).toHaveLength(1200);
  expect(offsets.splice(0)).toEqual([0, 500, 1000]);
  contacts[1].lect.first_name.en = 'Changed';
  contacts.unshift({ ...contacts[0], id: 1201, updated_at: '2026-12-16 12:00:01' });
  const refreshed = await read();
  expect(offsets.splice(0)).toEqual([0]);
  expect(refreshed).toHaveLength(1201);
  expect(refreshed.find(page => page.id === 2)?.lect.first_name).toEqual({ en: 'Changed' });
  expect(refreshed.at(-1)?.lect).not.toHaveProperty('phone');
  contacts.pop();
  expect((await read()).some(page => page.id === 1200)).toBe(false);
  expect(offsets).toEqual([0, 500, 1000]);
});
