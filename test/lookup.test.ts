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
